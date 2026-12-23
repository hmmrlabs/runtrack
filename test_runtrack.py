import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from runtrack import Client, MAX_INT, make_server


class TrackerTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "test.db"
        self.launch()

    def launch(self):
        self.server = make_server("127.0.0.1", 0, self.db)
        self.thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": .01})
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.client = Client(self.url)
        self.addCleanup(self.stop)

    def stop(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.thread.join()
            self.server = None

    def get(self, path):
        with urlopen(self.url + path, timeout=3) as response:
            return json.load(response)

    def test_run_lifecycle_and_persistence(self):
        run = self.client.start("evaluation", "baseline", model="org/model", revision="commit",
                                config={"seed": 42})
        self.client.start("other", "control")
        run.log(10, metrics={"loss": .75}, tokens={"input": 26, "output": 6})
        run.log(2, metrics={"loss": 1.5}, tokens={"input": 10, "training": 1000})
        run.log(10, metrics={"loss": .5}, tokens={"input": 30})
        run.finish()
        run.finish()
        self.stop()
        self.launch()
        path = f"/api/runs/{run.id}"
        result = self.get(path)
        self.assertEqual(result["config"], {"seed": 42})
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["revision"], "commit")
        self.assertEqual(result["tokens"], {"input": "40", "output": "6", "training": "1000"})
        self.assertEqual(self.get(path + "/series?metric=loss")["points"], [[2, 1.5], [10, .5]])
        self.assertEqual([r["id"] for r in self.get("/api/runs?project=evaluation")["runs"]], [run.id])

    def test_invalid_log_is_atomic(self):
        run = self.client.start("project", "run")
        for tokens in ({"input": -1}, {"input": True}, {"input": 1.5}, {"unexpected": 10}):
            with self.assertRaises(HTTPError) as result:
                run.log(0, metrics={"loss": 1}, tokens=tokens)
            self.assertEqual(result.exception.code, 400)
        self.assertEqual(self.get(f"/api/runs/{run.id}")["metrics"], [])
        run.finish("failed")
        with self.assertRaises(HTTPError) as result:
            run.log(0, metrics={"loss": 1})
        self.assertEqual(result.exception.code, 409)

    def test_exact_token_totals(self):
        run = self.client.start("project", "run")
        for step in range(2):
            run.log(step, tokens={"training": MAX_INT})
        self.assertEqual(self.get(f"/api/runs/{run.id}")["tokens"]["training"], str(2 * MAX_INT))

    def test_malformed_json(self):
        request = Request(self.url + "/api/runs", b'{"x":1e999}', {"Content-Type": "application/json"})
        with self.assertRaises(HTTPError) as result:
            urlopen(request, timeout=3)
        self.assertEqual(result.exception.code, 400)

    def test_dashboard_assets(self):
        for path, mime in (("/", "text/html"), ("/app.js", "text/javascript"), ("/style.css", "text/css")):
            with urlopen(self.url + path, timeout=3) as response:
                self.assertEqual(response.headers.get_content_type(), mime)
                self.assertTrue(response.read())
