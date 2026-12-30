#!/usr/bin/env python3
"""Read one current ibclient paper account. No login, orders, proxies or redirects."""
import argparse
import http.client
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
from datetime import UTC, datetime

MAX_BODY = 8 * 1024 * 1024


class ExportError(Exception):
    """Only public, non-sensitive messages may be attached to these errors."""


def require(condition, message="Unerwartetes Datenformat von ibclient."):
    if not condition:
        raise ExportError(message)


def read_local(path, port):
    # Numeric loopback only. HTTPConnection does not consult proxy environment
    # variables, use cookies, or automatically follow HTTP redirects.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        conn.request("GET", path, headers={"Accept": "application/json"})
        response = conn.getresponse()
        raw = response.read(MAX_BODY + 1)
        require(len(raw) <= MAX_BODY, "Antwort von ibclient zu groß.")
        if response.status == 404 and path.startswith("/agents/decisions?day="):
            # Only the specific "nothing today" case. A missing route is a failure.
            day = path.split("=")[-1]
            data = json.loads(raw)
            if isinstance(data, dict) and data.get("detail") == f"the agents decided nothing on {day}":
                return {"day": day, "rows": []}
        require(response.status == 200, f"ibclient meldet HTTP {response.status} für {path}.")
        doc = json.loads(raw)
        require(isinstance(doc, dict))
        if path == "/health":
            return doc  # Health is the only unwrapped response.
        require(doc.get("success") is True and "data" in doc)
        return doc["data"]
    finally:
        conn.close()


def paper_identity(health):
    require(isinstance(health, dict) and health.get("mode") == "paper_trading",
            "Abbruch. Kein bestätigter Simulationsmodus.")
    require(health.get("status") == "healthy" and health.get("ib_connected") is True
            and health.get("ib_server_connected") is True,
            "Abbruch. Keine stabile IBKR-Verbindung.")
    accounts = health.get("accounts")
    require(isinstance(accounts, list) and len(accounts) == 1
            and isinstance(accounts[0], str) and re.fullmatch(r"DU[0-9]+", accounts[0]),
            "Abbruch. Genau ein DU-Paperkonto erforderlich.")
    # Use the same NY calendar day that ibclient uses to index its journal.
    stamp = datetime.fromisoformat(health["ny_time"])
    require(stamp.tzinfo is not None)
    return accounts[0], stamp.date().isoformat()


def numeric(value):
    if value is None:
        return None
    require(type(value) in (float, int) and math.isfinite(value))
    return value


def text(value, limit=2048):
    if value is None:
        return None
    require(isinstance(value, str))
    # Do not export error dumps, account numbers, credentials or control sequences.
    value = "".join(c if c.isprintable() else " " for c in value)
    value = re.sub(r"(?i)\bD?[UFA]\d{3,}\b", "[Konto]", value)
    value = re.sub(r"(?i)\b(?:sk-[\w-]+|bearer\s+\S+|(?:api[_ -]?key|token|password|secret)"
                   r"\s*[:=]\s*\S+|https?://\S+)", "[entfernt]", value)
    return value[:limit]


def decision(row, day):
    require(isinstance(row, dict))
    stamp = datetime.fromisoformat(row["time"])
    require(stamp.tzinfo is not None and stamp.date().isoformat() == day,
            "Eintrag außerhalb des angeforderten Journaltages.")
    said = row.get("said")
    # ibclient uses the reason field for raw API failures when there is no decision.
    reason = text(row.get("reason")) if said is not None else None
    return {
        "timestamp": stamp.isoformat(), "symbol": text(row["symbol"], 48),
        "kind": text(row.get("kind"), 24), "action": text(said, 32),
        "title": text(row.get("title"), 500), "reason": reason,
        "source": text(row.get("source"), 160), "agent": text(row.get("agent"), 64),
        "direction": text(row.get("direction"), 12), "chance": numeric(row.get("chance")),
        "horizon_days": numeric(row.get("days")),
    }


def snapshot(get):
    start = get("/health")
    account, day = paper_identity(start)
    profile = get("/account/profile")
    pnl = get("/account/pnl")
    positions = get("/positions/")
    journal = get(f"/agents/decisions?day={day}")
    end = get("/health")
    require(paper_identity(end) == (account, day),
            "Konto oder Handelstag hat während des Abrufs gewechselt.")
    require(all(isinstance(rows, list) for rows in (profile, pnl, positions)))
    for rows in (profile, pnl, positions):
        require(all(isinstance(r, dict) and r.get("account") == account for r in rows),
                "Die Antwort enthält Daten eines anderen oder unbekannten Kontos.")
    require(len(pnl) <= 1, "Mehrere P&L-Datensätze erhalten.")
    figures = pnl[0] if pnl else {}
    currencies = {r.get("currency") for r in profile if r.get("tag") == "NetLiquidation"}
    currency = next(iter(currencies)) if len(currencies) == 1 else None
    if not isinstance(currency, str) or not re.fullmatch("[A-Z]{3}", currency):
        currency = None
    require(isinstance(journal, dict) and journal.get("day") == day
            and isinstance(journal.get("rows"), list))
    feed = (end.get("market_data") or {}).get("live")
    return {
        "schema_version": 1, "mode": "paper_trading",
        "captured_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "trading_day": day, "market_data_live": feed if type(feed) is bool else None,
        "currency": currency, "daily_pnl": numeric(figures.get("dailyPnL")),
        "realized_pnl": numeric(figures.get("realizedPnL")),
        "unrealized_pnl": numeric(figures.get("unrealizedPnL")),
        "positions": [{
            "symbol": text(p["symbol"], 48), "quantity": numeric(p["position"]),
            "currency": text(p.get("currency"), 3), "security_type": text(p.get("secType"), 16),
            "local_symbol": text(p.get("localSymbol"), 64),
        } for p in positions],
        "decisions": [decision(row, day) for row in journal["rows"]],
    }


def save(path, payload):
    """Replace only after the complete, validated snapshot has been written."""
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        name = tmp.name
        try:
            tmp.write(payload.encode("utf-8"))
            tmp.close()
            os.replace(name, path)
        finally:
            Path(name).unlink(missing_ok=True)


def main(argv=None):
    cli = argparse.ArgumentParser(description="Aktueller ibclient-Paperbericht für ein einzelnes DU-Konto.")
    cli.add_argument("--port", type=int, default=8000, help="Lokaler ibclient-Port (Standard 8000)")
    cli.add_argument("--output", type=Path, help="JSON-Zieldatei, standardmäßig stdout")
    args = cli.parse_args(argv)
    if not 1 <= args.port <= 65535:
        cli.error("Port muss zwischen 1 und 65535 liegen.")
    try:
        report = snapshot(lambda path: read_local(path, args.port))
        payload = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
        if args.output is None:
            sys.stdout.write(payload)
        else:
            save(args.output, payload)
    except ExportError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except (OSError, http.client.HTTPException, ValueError, TypeError, KeyError,
            OverflowError, AttributeError, RecursionError):
        print("Export fehlgeschlagen. Lokales Backend, Antwortformat und Zielpfad prüfen.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
