"""Contract tests with a loopback fixture. No TWS, IBKR or other services needed."""
import io
import json
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import export_paper as bridge
else:
    import export_paper as bridge

DAY = "2026-11-13"
JOURNAL = "/agents/decisions?day=" + DAY


def fixture():
    # Fields model app/api/health.py, app/services/*_service.py and
    # upstream's test_agent_decisions.py. Fixtures are never used by the CLI.
    return {
        "/health": {"mode": "paper_trading", "accounts": ["DU123456"],
                    "ib_connected": True, "ib_server_connected": True, "status": "healthy",
                    "ny_time": DAY + "T09:41:00-05:00", "market_data": {"live": False}},
        "/account/profile": [{"account": "DU123456", "tag": "NetLiquidation",
                              "currency": "EUR", "value": 100000}],
        "/account/pnl": [{"account": "DU123456", "dailyPnL": -7.5, "realizedPnL": 0.0,
                          "unrealizedPnL": 35.1}],
        "/positions/": [{"account": "DU123456", "symbol": "XYZ", "position": 3, "secType": "STK"}],
        JOURNAL: {"day": DAY, "rows": [{
            "kind": "news", "title": "XYZ raises its outlook", "time": DAY + "T09:40:00-05:00",
            "said": "passed", "reason": "Outlook raised.", "days": 5, "symbol": "XYZ",
            "chance": 0.56, "direction": "down", "result": {"account": "DU123456"},
        }]},
    }


class PaperTest(unittest.TestCase):
    def setUp(self):
        self.data = fixture()

    def test_contract(self):
        report = bridge.snapshot(self.data.__getitem__)
        self.assertEqual(report["currency"], "EUR")
        self.assertEqual(report["daily_pnl"], -7.5)
        self.assertEqual(report["realized_pnl"], 0)
        self.assertIs(report["market_data_live"], False)
        self.assertEqual(report["positions"][0]["quantity"], 3)
        self.assertIsNone(report["positions"][0]["currency"])
        row = report["decisions"][0]
        self.assertEqual((row["action"], row["reason"], row["horizon_days"]),
                         ("passed", "Outlook raised.", 5))
        self.assertIsNone(row["source"])
        self.assertNotIn("DU123456", json.dumps(report))

    def test_no_fake_pnl_or_decisions(self):
        self.data["/account/pnl"] = []
        self.data[JOURNAL]["rows"] = []
        report = bridge.snapshot(self.data.__getitem__)
        self.assertIsNone(report["daily_pnl"])
        self.assertEqual(report["decisions"], [])

    def test_no_fetch_after_bad_health(self):
        for changes in ({"mode": "live_trading"}, {"ib_connected": False}, {"accounts": []},
                        {"accounts": ["U12345"]}, {"accounts": ["DU12345", "DU12346"]}):
            calls = []
            def get(path):
                calls.append(path)
                return self.data[path] | changes
            with self.assertRaises(bridge.ExportError):
                bridge.snapshot(get)
            self.assertEqual(calls, ["/health"])

    def test_account_changed(self):
        self.data["/positions/"][0]["account"] = "U12345"
        with self.assertRaises(bridge.ExportError):
            bridge.snapshot(self.data.__getitem__)

    def test_recheck_before_output(self):
        health = self.data["/health"]
        checks = iter([health, health | {"mode": "live_trading"}])
        with self.assertRaises(bridge.ExportError):
            bridge.snapshot(lambda p: next(checks) if p == "/health" else self.data[p])

    def test_no_stale_journal(self):
        self.data[JOURNAL]["day"] = "2026-11-12"
        with self.assertRaises(bridge.ExportError):
            bridge.snapshot(self.data.__getitem__)

    def test_no_error_dump(self):
        row = self.data[JOURNAL]["rows"][0]
        row.update(title="DU123456 token=secret99", said=None, reason="Internal error: secret99")
        payload = json.dumps(bridge.snapshot(self.data.__getitem__))
        self.assertNotIn("secret99", payload)
        self.assertNotIn("DU123456", payload)

    def test_atomic_file_and_preservation(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            out = Path(tmp) / "snapshot.json"
            with patch.object(bridge, "read_local", lambda path, port: self.data[path]):
                self.assertEqual(bridge.main(["--output", str(out)]), 0)
                original = out.read_bytes()
                self.assertEqual(json.loads(original)["mode"], "paper_trading")
                self.data["/health"]["mode"] = "live_trading"
                with redirect_stderr(io.StringIO()):
                    self.assertEqual(bridge.main(["--output", str(out)]), 1)
                self.assertEqual(out.read_bytes(), original)

    def test_loopback_only_get_and_no_redirects(self):
        seen = []
        data = self.data
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                seen.append((self.command, self.path))
                code = 200
                body = {"success": True, "data": data.get(self.path)}
                if self.path == "/health":
                    body = data[self.path]
                elif self.path == JOURNAL:
                    code = 404
                    body = {"success": False, "detail": "the agents decided nothing on " + DAY}
                elif self.path == "/test-redirect":
                    code = 302
                self.send_response(code)
                if code == 302:
                    self.send_header("Location", "/should-never-be-followed")
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .025})
            thread.start()
            try:
                with redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(bridge.main(["--port", str(server.server_port)]), 0)
                self.assertEqual(json.loads(output.getvalue())["decisions"], [])
                expected = ["/health", "/account/profile", "/account/pnl", "/positions/", JOURNAL, "/health"]
                self.assertEqual(seen, [("GET", p) for p in expected])
                with self.assertRaises(bridge.ExportError):
                    bridge.read_local("/test-redirect", server.server_port)
                self.assertEqual(seen[-1][1], "/test-redirect")
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
