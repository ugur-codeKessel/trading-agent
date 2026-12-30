"""Completely offline upload tests. Never call the real portal or broker."""
import io
import json
import os
import ssl
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

if __package__:
    from . import publish
    from .test_export_paper import fixture
else:
    import publish
    from test_export_paper import fixture


class PublishTest(unittest.TestCase):
    def setUp(self):
        self.payload = fixture()
        self.token = "test-value-for-local-mocks-only" * 2
        self.enterContext(patch.dict(os.environ, {"PAPER_UPLOAD_TOKEN": self.token,
                                                 "HTTPS_PROXY": "http://proxy.invalid:9000"}))
        self.output = self.enterContext(redirect_stdout(io.StringIO()))
        self.errors = self.enterContext(redirect_stderr(io.StringIO()))
        self.read = self.enterContext(patch.object(publish.export_paper, "read_local",
                                      side_effect=lambda path, port: self.payload[path]))
        self.https = self.enterContext(patch.object(publish.http.client, "HTTPSConnection"))
        self.sleep = self.enterContext(patch.object(publish.time, "sleep", side_effect=KeyboardInterrupt))
        self.conn = self.https.return_value
        self.conn.getresponse.return_value.status = 201

    def tearDown(self):
        for stream in (self.output, self.errors):
            self.assertNotIn(self.token, stream.getvalue())
            self.assertNotIn("DU123456", stream.getvalue())

    def test_one_shot(self):
        self.assertEqual(publish.main([]), 0)
        self.https.assert_called_once()
        self.assertEqual(self.https.call_args.args, ("codekessel-trading-agent.vercel.app", 443))
        tls = self.https.call_args.kwargs["context"]
        self.assertTrue(tls.check_hostname)
        self.assertEqual(tls.verify_mode, ssl.CERT_REQUIRED)
        self.conn.request.assert_called_once()
        request = self.conn.request.call_args
        self.assertEqual(request.args, ("POST", "/api/report"))
        self.assertEqual(request.kwargs["headers"]["Authorization"], "Bearer " + self.token)
        body = request.kwargs["body"].decode("utf-8")
        self.assertNotIn("DU123456", body)
        self.assertNotIn(self.token, body)
        self.assertEqual(json.loads(body)["decisions"][0]["reason"], "Outlook raised.")
        self.assertEqual(json.loads(body)["schema_version"], 2)
        self.assertEqual(json.loads(body)["executions"], [])
        self.assertIsNone(json.loads(body)["model_cost_usd"])
        self.assertIn("201", self.output.getvalue())
        self.conn.close.assert_called_once()
        self.sleep.assert_not_called()

    def test_override_uses_exact_host(self):
        self.assertEqual(publish.main(["--port", "8020", "--origin", "https://portal.example:9443/"]), 0)
        self.assertEqual(self.https.call_args.args, ("portal.example", 9443))
        self.assertTrue(all(call.args[1] == 8020 for call in self.read.call_args_list))

    def test_bad_args_never_connect(self):
        for origin in ("http://example.org", "https://user@example.org", "https://example.org/a",
                       "https://example.org?", "https://example.org#x", "https://host:65536",
                       "https://bad..example", "https://host:0", "https://host\\@bad"):
            with self.assertRaises(SystemExit):
                publish.main(["--origin", origin])
        with self.assertRaises(SystemExit):
            publish.main(["--interval", "299"])
        self.https.assert_not_called()
        self.read.assert_not_called()

    def test_missing_or_invalid_token(self):
        for value in ("", "value\r\nheader: bad", " "):
            os.environ["PAPER_UPLOAD_TOKEN"] = value
            self.assertEqual(publish.main([]), 1)
        self.https.assert_not_called()
        self.read.assert_not_called()

    def test_non_paper_never_uploaded(self):
        self.payload["/health"]["mode"] = "live_trading"
        self.assertEqual(publish.main([]), 1)
        with self.assertRaises(publish.StopUpload):
            publish.upload(("example.invalid", 443), self.token,
                           {"mode": "live_trading", "schema_version": 2, "executions": [], "model_cost_usd": None})
        self.https.assert_not_called()

    def test_v1_never_uploaded(self):
        with self.assertRaises(publish.StopUpload):
            publish.upload(("example.invalid", 443), self.token,
                           {"mode": "paper_trading", "schema_version": 1})
        self.https.assert_not_called()

    def test_redirect_is_fatal(self):
        self.conn.getresponse.return_value.status = 307
        self.assertEqual(publish.main(["--interval", "300"]), 1)
        self.https.assert_called_once()
        self.conn.request.assert_called_once()
        self.conn.close.assert_called_once()
        self.sleep.assert_not_called()

    def test_only_201_is_success(self):
        for status in (200, 202, 204, 301, 302, 401, 403, 429, 500):
            self.conn.getresponse.return_value.status = status
            self.assertEqual(publish.main([]), 1)
        self.assertEqual(self.output.getvalue(), "")

    def test_intermittent_failure_refreshes_snapshot(self):
        self.sleep.side_effect = [None, KeyboardInterrupt]
        self.conn.getresponse.return_value.status = 503
        self.assertEqual(publish.main(["--interval", "300"]), 130)
        self.assertEqual(self.https.call_count, 2)
        self.assertEqual([c.args for c in self.sleep.call_args_list], [(300,), (300,)])
        self.assertEqual(sum(call.args[0] == "/health" for call in self.read.call_args_list), 4)

    def test_certificate_error_stops_without_printing_details(self):
        self.conn.request.side_effect = ssl.SSLCertVerificationError(self.token)
        self.assertEqual(publish.main(["--interval", "300"]), 1)
        self.conn.close.assert_called_once()
        self.sleep.assert_not_called()


if __name__ == "__main__":
    unittest.main()
