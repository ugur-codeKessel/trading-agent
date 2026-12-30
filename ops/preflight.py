#!/usr/bin/env python3
"""Read only local Paper data. Never print raw backend fields or contact the portal."""
import argparse
from datetime import UTC, datetime
import http.client
import os
from pathlib import Path
import re
import sys
from zoneinfo import ZoneInfo

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from paper_bridge import export_paper

CONFIG = ("ANTHROPIC_API_KEY", "SEC_USER_AGENT")
LOCAL_ERRORS = (OSError, http.client.HTTPException, export_paper.ExportError,
                TypeError, ValueError, AttributeError, KeyError, OverflowError, RecursionError)


def backend_settings(path, environ):
    """Read two simple dotenv assignments without executing or resolving them."""
    values = {}
    if path:
        with path.open(encoding="utf-8-sig") as file:
            for line in file:
                match = re.fullmatch(r"(?:export\s+)?(ANTHROPIC_API_KEY|SEC_USER_AGENT)\s*=\s*(.*)", line.strip())
                if match:
                    name, raw = match.groups()
                    value = re.split(r"\s+#", raw, maxsplit=1)[0].strip().strip("\"'")
                    if not value.startswith(("$", "#")):
                        values[name] = value
    values.update({k: environ[k] for k in CONFIG if k in environ})
    return values


def sec_recent(health, now):
    feed = health.get("news_feed") or {}
    sec = feed.get("sec") or {}
    if sec.get("on") is not True or sec.get("error") or "SEC" in (feed.get("down") or {}):
        return False
    last = datetime.fromisoformat(sec.get("last_ok") or "")
    return last.tzinfo is not None and 0 <= (now - last).total_seconds() <= 300


def inspect(get, settings, token, now):
    lines = []

    def check(label, ok, yes, no, blocking=False):
        status = "OK" if ok else ("STOPP" if blocking else "HINWEIS")
        lines.append(f"[{status}] {label} – {yes if ok else no}")
        return bool(ok)

    key = settings.get("ANTHROPIC_API_KEY", "").strip()
    check("KI", key, "API-Schlüssel gesetzt. Zugriff ungeprüft.",
          "Kein API-Schlüssel sichtbar. Eine Anmeldung über ant ist hier nicht prüfbar.")
    agent = settings.get("SEC_USER_AGENT", "").strip()
    contact = re.search(r"\S\s+[^\s@]+@[^\s@]+\.[^\s@]+", agent) and "example.com" not in agent.lower()
    check("SEC-Konfiguration", contact, "Kontaktangabe vorhanden.",
          "Name und Kontaktadresse lokal nicht erkennbar.")
    ready = check("Upload", re.fullmatch(r"[!-~]{1,4096}", token),
                  "Token formal gültig. Kein Online-Test.", "Token fehlt oder hat ein ungültiges Format.", True)

    try:
        # Keep the exported snapshot's two independent health checks.
        health = get("/health")
        export_paper.paper_identity(health)
    except LOCAL_ERRORS:
        check("Paper", False, "", "Keine bestätigte Verbindung zu genau einem DU-Paperkonto. "
              "Backend, Paper-Anmeldung und Gateway prüfen.", True)
        return lines, False
    check("Paper", True, "Ein DU-Paperkonto und beide Verbindungen bestätigt.", "")
    try:
        recent = sec_recent(health, now)
    except LOCAL_ERRORS:
        recent = False
    check("SEC-Abruf", recent, "Backend meldet erfolgreichen Abruf in den letzten fünf Minuten.",
          "Kein aktueller erfolgreicher Abruf bestätigt.")

    first = True

    def snapshot_get(path):
        nonlocal first
        if first and path == "/health":
            first = False
            return health
        return get(path)

    try:
        report = export_paper.snapshot(snapshot_get)
        today = now.astimezone(ZoneInfo("America/New_York")).date().isoformat()
    except LOCAL_ERRORS:
        check("Tagesstand", False, "", "Bericht unvollständig, Konto gewechselt oder Zeitzone fehlt.", True)
        return lines, False

    current = check("Tagesstand", report["trading_day"] == today,
                    f"Bericht für {today} (New York) lesbar.", "Handelstag und Systemdatum widersprechen sich.", True)
    check("Echtzeitdaten", report["market_data_live"] is True,
          "Backend meldet Echtzeitfeed. Einzelkurse können abweichen.",
          "Echtzeitfeed nicht bestätigt. Daten können verzögert sein.")
    check("Tagesergebnis", report["daily_pnl"] is not None,
          "Tageswert vorhanden.", "Noch kein Tageswert vorhanden.")
    check("Journal", any(row["action"] for row in report["decisions"]),
          "Heute sind Entscheidungen protokolliert.", "Heute noch keine Entscheidungen nachgewiesen.")
    return lines, ready and current


def main(argv=None):
    cli = argparse.ArgumentParser(description="Lokale Prüfung ohne Upload, Orders oder Agentenstart.")
    cli.add_argument("--port", type=int, default=8000, help="ibclient-Port auf 127.0.0.1")
    cli.add_argument("--backend-env", type=Path, help="Optionaler Pfad zur lokalen Backend-.env")
    cli.add_argument("--token-stdin", action="store_true", help="Upload-Token aus einer Pipe einlesen")
    args = cli.parse_args(argv)
    if not 1 <= args.port <= 65535:
        cli.error("Ungültiger Port.")
    try:
        settings = backend_settings(args.backend_env, os.environ)
    except (OSError, UnicodeError):
        print("[HINWEIS] Backend-Konfigurationsdatei nicht lesbar. Prüfe nur die Prozessumgebung.")
        settings = backend_settings(None, os.environ)
    token = os.environ.get("PAPER_UPLOAD_TOKEN", "")
    if args.token_stdin:
        if sys.stdin.isatty():
            cli.error("--token-stdin nur mit einer Pipe verwenden.")
        try:
            token = sys.stdin.buffer.read(4099).decode("ascii").rstrip("\r\n")
        except (OSError, UnicodeError):
            token = ""
    lines, ok = inspect(lambda path: export_paper.read_local(path, args.port), settings, token, datetime.now(UTC))
    print(*lines, sep="\n")
    print("Lokale Exportprüfung bestanden." if ok else "Export noch nicht bereit.")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
