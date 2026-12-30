"""Offline-only checks. No sockets, account credentials or disk fixtures."""
from contextlib import redirect_stdout
from datetime import datetime
import io
import os
from pathlib import Path
import unittest
from unittest.mock import patch, mock_open

if __package__:
    from . import preflight
else:
    import preflight


NOW = datetime.fromisoformat("2026-12-31T02:00:00+00:00")
DAY = "2026-12-30"
JOURNAL = "/agents/decisions?day=" + DAY
STAMP = DAY + "T20:59:30-05:00"
KEYS = {"ANTHROPIC_API_KEY": "fixture-value", "SEC_USER_AGENT": "Test contact@fixture.test"}


class PreflightTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.health = {
            "status": "healthy", "mode": "paper_trading", "accounts": ["DU0000"],
            "ib_connected": True, "ib_server_connected": True, "ny_time": STAMP,
            "market_data": {"live": True},
            "news_feed": {"sec": {"on": True, "last_ok": STAMP, "error": None}, "down": {}},
        }
        self.data = {
            "/health": self.health, "/account/profile": [], "/positions/": [], "/orders/executions": [],
            "/account/pnl": [{"account": "DU0000", "dailyPnL": 0}],
            JOURNAL: {"day": DAY, "rows": [
                {"time": STAMP, "symbol": "PRIVATE", "said": "pass", "reason": "PRIVATE"}]},
        }

    def get(self, route):
        self.calls.append(route)
        return self.data[route]

    def result(self, token="stub", settings=KEYS, now=NOW):
        lines, ok = preflight.inspect(self.get, settings, token, now)
        plain = "\n".join(lines)
        for value in ["DU0000", "PRIVATE", "stub", *KEYS.values()]:
            self.assertNotIn(value, plain)
        return plain, ok

    def test_new_york_calendar_and_read_only_routes(self):
        plain, ok = self.result()
        self.assertTrue(ok)
        self.assertNotIn("HINWEIS", plain)
        self.assertIn(DAY, plain)
        self.assertEqual(self.calls, ["/health", "/account/profile", "/account/pnl",
                                     "/positions/", "/orders/executions", JOURNAL, "/health"])

    def test_never_reads_positions_after_unconfirmed_paper_health(self):
        for changes in ({"mode": "live_trading"}, {"ib_server_connected": False},
                        {"accounts": ["DU0000", "DU0001"]}, {"accounts": ["U0000"]}):
            self.calls.clear()
            self.data["/health"] = self.health | changes
            self.assertFalse(self.result()[1])
            self.assertEqual(self.calls, ["/health"])

    def test_mixed_account_never_passes(self):
        self.data["/account/pnl"][0]["account"] = "DU0001"
        self.assertFalse(self.result()[1])

    def test_missing_optional_data_is_not_claimed_or_blocked(self):
        self.health["market_data"] = {"live": False}
        self.health["news_feed"] = {}
        self.data[JOURNAL]["rows"] = []
        self.data["/account/pnl"] = []
        plain, ok = self.result(settings={})
        self.assertTrue(ok)
        for label in ["KI", "SEC-Konfiguration", "SEC-Abruf", "Echtzeitdaten", "Tagesergebnis", "Journal"]:
            self.assertIn("[HINWEIS] " + label, plain)

    def test_older_failed_or_disabled_sec_feed_is_not_counted(self):
        for change in ({"on": False}, {"error": "PRIVATE"}, {"last_ok": DAY + "T20:53:00-05:00"},
                       {"last_ok": "PRIVATE"}, {"last_ok": None}):
            self.health["news_feed"]["sec"] = {"on": True, "last_ok": STAMP} | change
            self.assertIn("[HINWEIS] SEC-Abruf", self.result()[0])
        self.health["news_feed"] = {"sec": {"on": True, "last_ok": STAMP}, "down": {"SEC": 600}}
        self.assertIn("[HINWEIS] SEC-Abruf", self.result()[0])

    def test_stale_day_missing_or_bad_credentials(self):
        self.assertFalse(self.result(now=NOW.replace(hour=21))[1])
        for token in ("", "unsafe\nvalue", " ", "x" * 4097):
            self.assertFalse(self.result(token=token)[1])

    def test_backend_env_is_data_not_shell_input(self):
        content = 'export SEC_USER_AGENT="Test contact@fixture.test"\nANTHROPIC_API_KEY=${DUMMY}\nOTHER=x\n'
        with patch.object(Path, "open", mock_open(read_data=content)):
            self.assertEqual(preflight.backend_settings(Path(".env"), {}), {"SEC_USER_AGENT": KEYS["SEC_USER_AGENT"]})
            self.assertEqual(preflight.backend_settings(Path(".env"), KEYS), KEYS)

    def test_cli_with_pipe_cannot_disclose_errors(self):
        output = io.StringIO()
        with patch.dict(os.environ, KEYS, clear=True), patch.object(
            preflight.export_paper, "read_local", side_effect=OSError("PRIVATE")
        ) as read, patch("sys.stdin", io.TextIOWrapper(io.BytesIO(b"stub\n"))), redirect_stdout(output):
            self.assertEqual(preflight.main(["--port", "8020", "--token-stdin"]), 1)
        read.assert_called_once_with("/health", 8020)
        self.assertIn("[OK] Upload", output.getvalue())
        for value in ("stub", "PRIVATE", *KEYS.values()):
            self.assertNotIn(value, output.getvalue())


if __name__ == "__main__":
    unittest.main()
