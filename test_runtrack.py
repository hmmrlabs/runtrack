import json
import sqlite3
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.error import HTTPError
from urllib.parse import quote, unquote
from urllib.request import Request, urlopen

from runtrack import Client, MAX_INT, import_datasets, make_server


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
        self.assertIsNotNone(self.get("/api/runs?project=evaluation")["runs"][0]["finished_at"])
        projects = self.get("/api/projects")["projects"]
        self.assertEqual([(p["name"], p["runs"]) for p in projects], [("other", 1), ("evaluation", 1)])

    def test_failure_reason_and_links(self):
        run = self.client.start("p", "r", links={"slack": "https://example.slack.com/archives/C1/p1"})
        with self.assertRaises(HTTPError) as caught:
            self.client.start("p", "bad", links={"x": "javascript:alert(1)"})
        self.assertIn("Links must be http or https URLs", str(caught.exception))
        run.finish("failed", error="x" * 30000 + "Traceback end")
        run.finish("failed", error="later text is not kept", links={"log": "http://host/log"})
        with self.assertRaises(HTTPError) as caught:
            run.finish("completed")
        self.assertEqual(caught.exception.code, 409)
        with self.assertRaises(HTTPError):
            run.finish("failed", links={"bad label!": "https://x"})
        result = self.get(f"/api/runs/{run.id}")
        self.assertEqual(result["status"], "failed")
        self.assertEqual(len(result["error"]), 20000)
        self.assertTrue(result["error"].endswith("Traceback end"))
        self.assertEqual(result["links"], {"slack": "https://example.slack.com/archives/C1/p1",
                                           "log": "http://host/log"})
        plain = self.client.start("p", "plain")
        self.assertEqual(self.get(f"/api/runs/{plain.id}")["links"], {})
        self.assertEqual(self.get(f"/api/runs/{plain.id}")["error"], "")

    def test_stored_log_is_served_unzipped(self):
        import gzip, io
        from unittest import mock
        import runtrack
        run = self.client.start("p", "r")
        with self.assertRaises(HTTPError) as caught:
            self.get(f"/api/runs/{run.id}/output")
        self.assertEqual(caught.exception.code, 404)
        with self.assertRaises(HTTPError):
            run.finish("failed", log="https://example.com/x.log")
        run.finish("failed", error="boom", log="gs://logs-bucket/job-logs/j1.log.gz")
        self.assertEqual(self.get(f"/api/runs/{run.id}")["log_uri"], "gs://logs-bucket/job-logs/j1.log.gz")
        with self.assertRaises(HTTPError) as caught:
            self.get(f"/api/runs/{run.id}/output")
        self.assertEqual(caught.exception.code, 503)
        token = self.db.with_name("token")
        token.write_text("tok\n")
        self.server.gcs_token_file = token
        seen = []

        def fake_urlopen(request, timeout):
            seen.append((request.full_url, request.headers.get("Authorization")))
            return io.BytesIO(gzip.compress(b"line 1\nTraceback\nRuntimeError: no cc\n"))

        with mock.patch.object(runtrack, "urlopen", fake_urlopen):
            with urlopen(self.url + f"/api/runs/{run.id}/output", timeout=3) as response:
                self.assertEqual(response.headers.get_content_type(), "text/plain")
                self.assertTrue(response.read().endswith(b"RuntimeError: no cc\n"))
        self.assertEqual(seen, [("https://storage.googleapis.com/storage/v1/b/logs-bucket/o/"
                                 "job-logs%2Fj1.log.gz?alt=media", "Bearer tok")])

    def test_live_local_log_is_tailed_by_offset(self):
        logs = self.db.with_name("logs")
        logs.mkdir()
        log = logs / "job1.log"
        log.write_bytes(b"loading\n")
        for bad in ("local:../etc/passwd", "local:a/b", "file:///etc/passwd"):
            with self.assertRaises(HTTPError):
                self.client._post("/api/runs", {"project": "p", "name": "r", "log": bad})
        run_id = self.client._post("/api/runs", {"project": "p", "name": "r", "log": "local:job1.log"})["id"]

        def output(query):
            with urlopen(f"{self.url}/api/runs/{run_id}/output?{query}", timeout=3) as response:
                return response.read(), int(response.headers["X-Log-Offset"])

        with self.assertRaises(HTTPError) as caught:
            output("offset=0")
        self.assertEqual(caught.exception.code, 503)  # no --log-dir
        self.server.log_dir = logs
        self.assertEqual(output("offset=0"), (b"loading\n", 8))
        with log.open("ab") as file:
            file.write(b"step 1\rstep 2\n")
        self.assertEqual(output("offset=8"), (b"step 1\rstep 2\n", 22))
        self.assertEqual(output("offset=22"), (b"", 22))
        self.assertEqual(output("tail=7"), (b"step 2\n", 22))
        from runtrack import Run
        Run(self.client, run_id).finish()  # the job's own finish keeps the pointer
        self.assertEqual(self.get(f"/api/runs/{run_id}")["log_uri"], "local:job1.log")
        Run(self.client, run_id).finish(log="gs://logs-bucket/job-logs/j1.log.gz")
        self.assertEqual(self.get(f"/api/runs/{run_id}")["log_uri"], "gs://logs-bucket/job-logs/j1.log.gz")
        log.unlink()
        Run(self.client, run_id).finish(log="local:job1.log")
        with self.assertRaises(HTTPError) as caught:
            output("offset=0")
        self.assertEqual(caught.exception.code, 404)

    def test_old_database_gains_new_columns(self):
        self.stop()
        with sqlite3.connect(self.db) as db:
            db.execute("ALTER TABLE runs DROP COLUMN error")
            db.execute("ALTER TABLE runs DROP COLUMN links")
            db.execute("ALTER TABLE runs DROP COLUMN log_uri")
            db.execute("ALTER TABLE runs DROP COLUMN images")
        self.launch()
        run = self.client.start("p", "r")
        run.finish("failed", error="boom", images={"sheet": "gs://bkt/sheet.png"})
        self.assertEqual(self.get(f"/api/runs/{run.id}")["error"], "boom")
        self.assertEqual(self.get(f"/api/runs/{run.id}")["images"], {"sheet": "gs://bkt/sheet.png"})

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
                self.assertIn("img-src 'self'", response.headers["Content-Security-Policy"])
                self.assertTrue(response.read())

    def test_images_attach_and_serve(self):
        import io
        from unittest import mock
        import runtrack
        sheet = "gs://renders-bucket/pilot/clip01/contact_sheet.png"
        run = self.client.start("render", "pilot", images={"clip01/sheet": sheet})
        for bad in ({"svg": "gs://bkt/x.svg"}, {"web": "https://example.com/x.png"},
                    {"local": "local:x.png"}, {"no type": "gs://bkt/x"}, {"bad label!": "gs://bkt/x.png"},
                    {f"i{n}": f"gs://bkt/{n}.png" for n in range(33)}):
            with self.assertRaises(HTTPError) as caught:
                run.finish("failed", images=bad)
            self.assertEqual(caught.exception.code, 400)
        run.finish("failed", error="sync step failed")
        run.finish("failed", images={"clip02/frame": "gs://renders-bucket/pilot/f.JPG"})
        self.assertEqual(self.get(f"/api/runs/{run.id}")["images"],
                         {"clip01/sheet": sheet, "clip02/frame": "gs://renders-bucket/pilot/f.JPG"})
        self.assertEqual(self.get(f"/api/runs/{run.id}")["error"], "sync step failed")

        def image(label):
            query = "?label=" + quote(label) if label is not None else ""
            with urlopen(f"{self.url}/api/runs/{run.id}/image{query}", timeout=3) as response:
                return response.headers, response.read()

        with self.assertRaises(HTTPError) as caught:
            image("clip01/sheet")
        self.assertEqual(caught.exception.code, 503)  # no --gcs-token-file
        token = self.db.with_name("token")
        token.write_text("tok\n")
        self.server.gcs_token_file = token
        png = b"\x89PNG\r\n\x1a\nrest"
        stored = {"pilot/clip01/contact_sheet.png": png, "pilot/f.JPG": b"\xff\xd8jpeg"}
        seen = []

        def fake_urlopen(request, timeout):
            seen.append(request.full_url)
            name = unquote(request.full_url.split("/o/")[1].split("?")[0])
            if name not in stored:
                raise HTTPError(request.full_url, 404, "Not Found", {}, io.BytesIO(b""))
            return io.BytesIO(stored[name])

        with mock.patch.object(runtrack, "urlopen", fake_urlopen):
            headers, body = image("clip01/sheet")
            self.assertEqual((headers.get_content_type(), body), ("image/png", png))
            self.assertEqual(headers["Cache-Control"], "private, max-age=300")
            self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
            self.assertEqual(image("clip02/frame")[0].get_content_type(), "image/jpeg")
            for label, code in (("missing", 404), (None, 400)):
                with self.assertRaises(HTTPError) as caught:
                    image(label)
                self.assertEqual(caught.exception.code, code)
            del stored["pilot/f.JPG"]
            with self.assertRaises(HTTPError) as caught:
                image("clip02/frame")
            self.assertEqual(caught.exception.code, 404)
            with mock.patch.object(runtrack, "MAX_IMAGE", 4), self.assertRaises(HTTPError) as caught:
                image("clip01/sheet")
            self.assertEqual(caught.exception.code, 502)  # refused whole, never cut
        self.assertEqual(seen[0], "https://storage.googleapis.com/storage/v1/b/renders-bucket/o/"
                                  "pilot%2Fclip01%2Fcontact_sheet.png?alt=media")

    def test_datasets_register_update_and_link_runs(self):
        self.client.dataset("isbi14", "gs://bucket/isbi14/", description="Cervical cytology",
                            license="unstated", size_bytes=279728004, files=9,
                            metadata={"source": "https://example.org/isbi14"})
        self.client.dataset("isbi14", "gs://bucket/isbi14-v2/", files=10)
        self.client.dataset("serv-ct", "gs://bucket/serv-ct/")
        run = self.client.start("cd-jepa", "probe", datasets=["serv-ct", "isbi14", "isbi14"])
        self.client.start("cd-jepa", "other")
        self.stop()
        self.launch()
        listed = {d["name"]: d for d in self.get("/api/datasets")["datasets"]}
        self.assertEqual(sorted(listed), ["isbi14", "serv-ct"])
        self.assertEqual(listed["isbi14"]["uri"], "gs://bucket/isbi14-v2/")
        self.assertEqual((listed["isbi14"]["files"], listed["isbi14"]["size_bytes"]), (10, None))
        self.assertEqual(listed["isbi14"]["metadata"], {})
        self.assertEqual(listed["isbi14"]["runs"], 1)
        details = self.get("/api/datasets/isbi14")
        self.assertEqual([r["id"] for r in details["runs"]], [run.id])
        self.assertEqual(self.get(f"/api/runs/{run.id}")["datasets"], ["isbi14", "serv-ct"])

    def test_dataset_errors(self):
        for name in ("", "../etc", "-x", "a" * 129, 7):
            with self.assertRaises(HTTPError) as result:
                self.client.dataset(name, "gs://bucket/x/")
            self.assertEqual(result.exception.code, 400)
        with self.assertRaises(HTTPError) as result:
            self.client.start("cd-jepa", "run", datasets=["missing"])
        self.assertEqual(result.exception.code, 404)
        self.assertEqual(self.get("/api/runs")["runs"], [])
        with self.assertRaises(HTTPError) as result:
            self.get("/api/datasets/missing")
        self.assertEqual(result.exception.code, 404)

    def test_import_datasets_from_toml(self):
        manifest = Path(self.db).with_name("datasets.toml")
        manifest.write_text(
            '[datasets.isbi14]\nuri = "gs://bucket/isbi14/"\nfiles = 9\n'
            '[datasets.isbi14.metadata]\nsha256s = "SHA256SUMS"\n'
            '[datasets.fmri]\nuri = "r2://bucket/fmri/"\nlicense = "internal"\n'
        )
        import_datasets(manifest, self.client)
        listed = {d["name"]: d for d in self.get("/api/datasets")["datasets"]}
        self.assertEqual(listed["isbi14"]["metadata"], {"sha256s": "SHA256SUMS"})
        self.assertEqual(listed["fmri"]["license"], "internal")
