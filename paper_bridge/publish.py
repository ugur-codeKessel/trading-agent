#!/usr/bin/env python3
"""Opt-in upload of one fresh, sanitised ibclient paper snapshot per invocation/interval."""
import argparse
import http.client
import json
import os
import re
import ssl
import sys
import time
from urllib.parse import urlsplit

if __package__:
    from . import export_paper
else:
    import export_paper

DEFAULT_ORIGIN = "https://codekessel-trading-agent.vercel.app"
REPORT_PATH = "/api/report"


class StopUpload(Exception):
    """Stop instead of retrying authentication, configuration or protocol errors."""


def parse_origin(value):
    """Accept an explicit HTTPS host and optional port, never credentials or paths."""
    try:
        if not value.isascii() or not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?/?", value):
            raise ValueError
        url = urlsplit(value)
        host = url.hostname
        if not host or len(host) > 253 or not all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
            for label in host.split(".")
        ) or url.port == 0:
            raise ValueError
        return host, url.port or 443
    except ValueError:
        raise argparse.ArgumentTypeError("Nur HTTPS-Portaladresse ohne Pfad oder Zugangsdaten.") from None


def upload(origin, token, report):
    if (report.get("mode") != "paper_trading"
            or report.get("schema_version") != export_paper.SCHEMA_VERSION
            or not isinstance(report.get("executions"), list) or "model_cost_usd" not in report):
        raise StopUpload("Kein gültiger Paperbericht. Upload abgebrochen.")
    payload = json.dumps(report, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    # Verified TLS without environment-based key logging. Direct HTTP client:
    # no HTTP(S)_PROXY, no cookies, no redirect following and no request traces.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    host, port = origin
    conn = http.client.HTTPSConnection(host, port, context=context, timeout=20)
    conn.set_debuglevel(0)
    try:
        conn.request("POST", REPORT_PATH, body=payload, headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": "Bearer " + token,
        })
        status = conn.getresponse().status
    finally:
        conn.close()
    # Do not log portal responses, credentials or account details.
    if status == 201:
        print("Paperbericht übernommen (HTTP 201).", flush=True)
        return True
    if status in (408, 429) or 500 <= status <= 599:
        print(f"Portal vorübergehend nicht verfügbar (HTTP {status}).", file=sys.stderr)
        return False
    raise StopUpload(f"Upload abgelehnt (HTTP {status}). Keine Weiterleitung oder Wiederholung.")


def run_once(args, token):
    try:
        report = export_paper.snapshot(lambda path: export_paper.read_local(path, args.port))
        return upload(args.origin, token, report)
    except export_paper.ExportError as exc:
        # The export module deliberately uses public, fixed error messages only.
        print(str(exc), file=sys.stderr)
    except ssl.SSLError:
        raise StopUpload("TLS-Prüfung fehlgeschlagen. Upload abgebrochen.") from None
    except (OSError, http.client.HTTPException, ValueError, TypeError, KeyError,
            OverflowError, AttributeError, RecursionError):
        print("Abruf oder Übertragung fehlgeschlagen. Keine Bestätigung erhalten.", file=sys.stderr)
    return False


def main(argv=None):
    cli = argparse.ArgumentParser(description="Aktuellen Paperbericht an das private Portal senden.")
    cli.add_argument("--origin", type=parse_origin, default=DEFAULT_ORIGIN,
                     help=f"Vertrauenswürdige HTTPS-Portaladresse (Standard {DEFAULT_ORIGIN})")
    cli.add_argument("--port", type=int, default=8000, help="Lokaler ibclient-Port (Standard 8000)")
    cli.add_argument("--interval", type=int, help="Wiederholung in Sekunden ab 300, sonst einmalig")
    args = cli.parse_args(argv)
    if not 1 <= args.port <= 65535:
        cli.error("Port muss zwischen 1 und 65535 liegen.")
    if args.interval is not None and args.interval < 300:
        cli.error("Intervall muss mindestens 300 Sekunden betragen.")
    token = os.environ.get("PAPER_UPLOAD_TOKEN", "")
    if not re.fullmatch(r"[!-~]{1,4096}", token):
        print("PAPER_UPLOAD_TOKEN fehlt oder ist ungültig.", file=sys.stderr)
        return 1
    try:
        while True:
            ok = run_once(args, token)
            if args.interval is None:
                return 0 if ok else 1
            time.sleep(args.interval)
    except StopUpload as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except OverflowError:
        print("Intervall zu groß.", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
