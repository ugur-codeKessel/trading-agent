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
        "/health": {"mode": "paper_trading", "accounts": ["DU123456"], "client_id": 41,
                    "ib_connected": True, "ib_server_connected": True, "status": "healthy",
                    "ny_time": DAY + "T09:41:00-05:00", "market_data": {"live": False}},
        "/account/profile": [{"account": "DU123456", "tag": "NetLiquidation",
                              "currency": "EUR", "value": 100000}],
        "/account/pnl": [{"account": "DU123456", "dailyPnL": -7.5, "realizedPnL": 0.0,
                          "unrealizedPnL": 35.1}],
        "/positions/": [{"account": "DU123456", "symbol": "XYZ", "position": 3, "secType": "STK"}],
        "/orders/executions": [],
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
        self.assertEqual(report["schema_version"], 2)
        self.assertEqual(report["executions"], [])
        self.assertIsNone(report["model_cost_usd"])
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
                expected = ["/health", "/account/profile", "/account/pnl", "/positions/",
                            "/orders/executions", JOURNAL, "/health"]
                self.assertEqual(seen, [("GET", p) for p in expected])
                with self.assertRaises(bridge.ExportError):
                    bridge.read_local("/test-redirect", server.server_port)
                self.assertEqual(seen[-1][1], "/test-redirect")
            finally:
                server.shutdown()
                thread.join()


class ExecutionTest(unittest.TestCase):
    def setUp(self):
        self.data = fixture()
        self.data[JOURNAL]["cost_usd"] = 0.016
        self.rows = self.data[JOURNAL]["rows"]
        self.rows[0].update(said="opened", direction="up", entryOrderId=81234)
        self.fill = {
            "execId": "abc.ef01.01.01", "account": "DU123456", "time": DAY + "T14:41:00Z",
            "orderId": 81234, "clientId": 41, "orderRef": "algo:agent_desk", "secType": "STK",
            "symbol": "XYZ", "side": "BOT", "shares": 3, "price": 28.5, "currency": "USD",
            "commission": 0.25, "commissionCurrency": "EUR", "realizedPNL": None,
            "permId": 92345, "exchange": "TEST",
        }
        self.fills = self.data["/orders/executions"]
        self.fills.append(self.fill)

    def report(self):
        return bridge.snapshot(self.data.__getitem__)

    def test_journal_identifiers_stay_local(self):
        labels = ("entryOrderId", "order_ref", "client-id", "execId", "permId", "account id")
        for label in labels:
            self.assertEqual(bridge.text("Test " + label + ": 7777"), "Test [Kennung]")

    def test_fill_contract_and_no_identifiers(self):
        doc = self.report()
        self.assertEqual(doc["model_cost_usd"], 0.016)
        self.assertEqual(doc["executions"], [{
            "timestamp": DAY + "T09:41:00-05:00", "symbol": "XYZ", "side": "BUY",
            "quantity": 3, "price": 28.5, "currency": "USD", "commission": 0.25,
            "commission_currency": "EUR", "realized_pnl": None, "security_type": "STK",
            "decision_index": 0,
        }])
        for value in ("DU123456", "81234", "92345", "abc.ef01", "algo:", "clientId", "entryOrderId"):
            self.assertNotIn(value, json.dumps(doc["executions"] + doc["decisions"]))

    def test_release_and_no_currency_fallback(self):
        self.rows[0].update(said="called", direction="down")
        self.fill.update(side="SLD", orderRef="algo:agent_releases", realizedPNL=-12,
                         currency="BASE", commissionCurrency=None)
        event, = self.report()["executions"]
        self.assertEqual((event["decision_index"], event["side"], event["realized_pnl"]), (0, "SELL", -12))
        self.assertIsNone(event["commission_currency"])
        self.assertIsNone(event["currency"])

    def test_no_guessing(self):
        for change in ({"clientId": 42}, {"clientId": None}, {"orderId": 81235},
                       {"orderId": 81234.0}, {"orderRef": "manual:dashboard"},
                       {"orderRef": "algo:agent_releases"}, {"orderRef": None},
                       {"symbol": "ZYX"}, {"secType": "OPT"}, {"side": "SLD"},
                       {"time": DAY + "T14:39:59Z"}):
            with self.subTest(change=change):
                self.fills[0] = self.fill | change
                self.assertIsNone(self.report()["executions"][0]["decision_index"])
        self.fills[0] = self.fill
        self.rows.append(dict(self.rows[0]))
        self.assertIsNone(self.report()["executions"][0]["decision_index"])
        self.rows.pop()
        self.rows[0].pop("entryOrderId")
        self.assertIsNone(self.report()["executions"][0]["decision_index"])

    def test_client_switch_or_missing_client(self):
        health = self.data["/health"]
        checks = iter([health, health | {"client_id": 75}])
        doc = bridge.snapshot(lambda p: next(checks) if p == "/health" else self.data[p])
        self.assertIsNone(doc["executions"][0]["decision_index"])
        health.pop("client_id")
        self.assertIsNone(self.report()["executions"][0]["decision_index"])

    def test_foreign_account_even_on_another_day(self):
        self.fill.update(account="U123456", time="2026-11-12T12:00:00Z")
        with self.assertRaises(bridge.ExportError):
            self.report()

    def test_duplicate_and_partial_execution(self):
        self.fills.extend([dict(self.fill), self.fill | {"execId": "abc.ef01.02.01"}])
        events = self.report()["executions"]
        self.assertEqual([x["decision_index"] for x in events], [0, 0])
        self.fills[1]["shares"] = 4
        with self.assertRaises(bridge.ExportError):
            self.report()

    def test_corrected_execution_arrives_before_original(self):
        self.fills.insert(0, self.fill | {"execId": "abc.ef01.01.02", "shares": 1})
        self.assertEqual([x["quantity"] for x in self.report()["executions"]], [1])

    def test_new_york_boundaries(self):
        self.fills.clear()
        for i, t in enumerate(("2026-11-13T04:59:59Z", "2026-11-13T05:00:00Z",
                               "2026-11-14T04:59:59Z", "2026-11-14T05:00:00Z")):
            self.fills.insert(0, self.fill | {"time": t, "execId": str(i)})
        actual = [event["timestamp"] for event in self.report()["executions"]]
        self.assertEqual(actual, [DAY + "T00:00:00-05:00", DAY + "T23:59:59-05:00"])
        self.assertEqual(bridge.ny_timestamp("2026-07-01T04:00:00Z").hour, 0)

    def test_midnight_during_snapshot(self):
        health = self.data["/health"]
        checks = iter([health, health | {"ny_time": "2026-11-14T00:00:00-05:00"}])
        with self.assertRaises(bridge.ExportError):
            bridge.snapshot(lambda p: next(checks) if p == "/health" else self.data[p])

    def test_reject_invalid_entries(self):
        for change in ({"shares": 0}, {"shares": True}, {"price": float("inf")}, {"side": "unknown"},
                       {"time": DAY + "T09:15:00"}, {"execId": None}, {"symbol": "DU123456"},
                       {"secType": ""}, {"commission": float("nan")}):
            with self.subTest(change=change), self.assertRaises(bridge.ExportError):
                self.fills[0] = self.fill | change
                self.report()

    def test_cost_nonnegative(self):
        self.data[JOURNAL]["cost_usd"] = 0
        self.assertEqual(self.report()["model_cost_usd"], 0)
        for cost in (-1, float("nan"), True):
            self.data[JOURNAL]["cost_usd"] = cost
            with self.assertRaises(bridge.ExportError):
                self.report()


if __name__ == "__main__":
    unittest.main()
