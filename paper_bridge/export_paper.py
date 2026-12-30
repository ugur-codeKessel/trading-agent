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
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MAX_BODY = 8 * 1024 * 1024
SCHEMA_VERSION = 2
AGENT_REFS = {"opened": "algo:agent_desk", "called": "algo:agent_releases"}
SIDES = {"BOT": "BUY", "SLD": "SELL", "BUY": "BUY", "SELL": "SELL"}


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


def ny_timestamp(value):
    """Normalize IB UTC executions and journal timestamps to the same calendar."""
    try:
        stamp = datetime.fromisoformat(value)
        require(stamp.tzinfo is not None, "Zeitstempel ohne Zeitzone.")
        return stamp.astimezone(ZoneInfo("America/New_York"))
    except ZoneInfoNotFoundError:
        raise ExportError("Zeitzonendaten für America/New_York fehlen. Bitte tzdata installieren.") from None
    except (TypeError, ValueError, OverflowError):
        raise ExportError("Ungültiger Zeitstempel im Paperbericht.") from None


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
    stamp = ny_timestamp(health.get("ny_time"))
    return accounts[0], stamp.date().isoformat()


def numeric(value):
    if value is None:
        return None
    # IB's UNSET_DOUBLE is finite but denotes an unavailable value.
    require(type(value) in (float, int) and abs(value) < 1e300 and math.isfinite(value))
    return value


def text(value, limit=2048):
    if value is None:
        return None
    require(isinstance(value, str))
    # Do not export error dumps, account numbers, credentials or control sequences.
    value = "".join(c if c.isprintable() else " " for c in value)
    value = re.sub(r"(?i)\bD?[UFA]\d{3,}\b", "[Konto]", value)
    value = re.sub(r"(?i)\b(?:(?:entry)?order[_ -]?(?:id|ref)|(?:client|exec|perm|account)[_ -]?id)"
                   r"\s*[:=]\s*\S+", "[Kennung]", value)
    value = re.sub(r"(?i)\b(?:sk-[\w-]+|bearer\s+\S+|(?:api[_ -]?key|token|password|secret)"
                   r"\s*[:=]\s*\S+|https?://\S+)", "[entfernt]", value)
    return value[:limit]


def decision(row, day):
    require(isinstance(row, dict))
    stamp = ny_timestamp(row.get("time"))
    require(stamp.date().isoformat() == day,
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


def currency_code(value):
    return value if isinstance(value, str) and re.fullmatch("[A-Z]{3}", value) else None


def entry_candidates(rows):
    """Never infer an entry from the symbol, timing or proximity alone."""
    candidates = {}
    for i, row in enumerate(rows):
        order = row.get("entryOrderId")
        if type(order) is int and order > 0:
            # Multiple journal rows for an order make attribution unsafe.
            candidates[order] = i if order not in candidates else None
    return candidates


def linked_decision(fill, side, stamp, client, candidates, rows):
    order = fill.get("orderId")
    if (type(order) is not int or type(client) is not int or client < 0
            or type(fill.get("clientId")) is not int or fill["clientId"] != client
            or fill.get("secType") != "STK"):
        return None
    index = candidates.get(order)
    if index is None:
        return None
    row = rows[index]
    ref = AGENT_REFS.get(row.get("said"))
    if (row.get("kind") != "news" or not ref or fill.get("orderRef") != ref
            or row.get("symbol") != fill.get("symbol")):
        return None
    if ny_timestamp(row["time"]).astimezone(UTC) > stamp.astimezone(UTC):
        return None
    if row.get("direction") not in (None, "up" if side == "BUY" else "down"):
        return None
    return index


def unique_fills(rows):
    """Keep distinct partial fills. Remove repeats and superseded IB corrections."""
    seen = {}
    latest = {}
    for fill in rows:
        ident = fill.get("execId")
        require(isinstance(ident, str) and ident.strip() and ident == ident.strip(),
                "Ausführung ohne eindeutige Kennung.")
        if ident in seen:
            require(seen[ident] == fill, "Widersprüchliche Daten zur selben Ausführung.")
            continue
        seen[ident] = fill
        # TWS corrections change only the final numeric suffix of a standard
        # four-part ExecId. Distinct partial fills have different prefixes.
        revision = re.fullmatch(r"([^.]+\.[^.]+\.\d+)\.(\d{1,9})", ident)
        key, version = (revision[1], int(revision[2])) if revision else (ident, None)
        group = (key, version is not None)
        if group in latest:
            previous, old = latest[group]
            require(version != previous and all(old.get(k) == fill.get(k) for k in
                    ("orderId", "clientId", "symbol", "secType", "orderRef")),
                    "Uneindeutige Ausführungskorrektur.")
            if version < previous:
                continue
        latest[group] = version, fill
    return (fill for _, fill in latest.values())


def executions(rows, journal_rows, client, day):
    candidates = entry_candidates(journal_rows)
    events = []
    for fill in unique_fills(rows):
        stamp = ny_timestamp(fill.get("time"))
        if stamp.date().isoformat() != day:
            continue  # TWS can return a wider time window than the journal.
        side = SIDES.get(fill.get("side"))
        quantity = numeric(fill.get("shares"))
        price = numeric(fill.get("price"))
        require(side and quantity is not None and quantity > 0 and price is not None,
                "Ungültige Ausführungswerte für Seite, Menge oder Preis.")
        symbol = fill.get("symbol")
        sec_type = fill.get("secType")
        require(isinstance(symbol, str) and symbol.strip() and symbol == text(symbol, 48)
                and isinstance(sec_type, str) and re.fullmatch("[A-Z0-9_]{1,16}", sec_type)
                and sec_type == text(sec_type, 16),
                "Ungültiges Symbol oder ungültiger Wertpapiertyp.")
        item = {
            "timestamp": stamp.isoformat(), "symbol": symbol, "side": side,
            "quantity": quantity, "price": price, "currency": currency_code(fill.get("currency")),
            "commission": numeric(fill.get("commission")),
            "commission_currency": currency_code(fill.get("commissionCurrency")),
            "realized_pnl": numeric(fill.get("realizedPNL")), "security_type": sec_type,
            "decision_index": linked_decision(fill, side, stamp, client, candidates, journal_rows),
        }
        events.append((stamp.astimezone(UTC), item))
    return [item for _, item in sorted(events, key=lambda event: event[0])]


def snapshot(get):
    start = get("/health")
    account, day = paper_identity(start)
    profile = get("/account/profile")
    pnl = get("/account/pnl")
    positions = get("/positions/")
    fills = get("/orders/executions")
    journal = get(f"/agents/decisions?day={day}")
    end = get("/health")
    require(paper_identity(end) == (account, day),
            "Konto oder Handelstag hat während des Abrufs gewechselt.")
    for rows in (profile, pnl, positions, fills):
        require(isinstance(rows, list))
        require(all(isinstance(r, dict) and r.get("account") == account for r in rows),
                "Die Antwort enthält Daten eines anderen oder unbekannten Kontos.")
    require(len(pnl) <= 1, "Mehrere P&L-Datensätze erhalten.")
    figures = pnl[0] if pnl else {}
    currencies = {r.get("currency") for r in profile if r.get("tag") == "NetLiquidation"}
    currency = currency_code(next(iter(currencies))) if len(currencies) == 1 else None
    require(isinstance(journal, dict) and journal.get("day") == day
            and isinstance(journal.get("rows"), list))
    feed = (end.get("market_data") or {}).get("live")
    cost = numeric(journal.get("cost_usd"))
    require(cost is None or cost >= 0, "Ungültige Modellkosten.")
    decisions = [decision(row, day) for row in journal["rows"]]
    client = start.get("client_id")
    if type(end.get("client_id")) is not int or end["client_id"] != client:
        client = None
    return {
        "schema_version": SCHEMA_VERSION, "mode": "paper_trading",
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
        "decisions": decisions, "model_cost_usd": cost,
        "executions": executions(fills, journal["rows"], client, day),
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
