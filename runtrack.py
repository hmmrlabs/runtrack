"""Runtrack: a small, dependency-free experiment tracker.

Serve the dashboard and API:  runtrack.py --db runs.sqlite3
Load a dataset manifest:      runtrack.py --import-datasets datasets.toml [--url URL]
"""

import argparse
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import gzip
import json
import math
from pathlib import Path
import re
import sqlite3
import tomllib
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit, parse_qs
from urllib.request import Request, urlopen
from uuid import uuid4
import os


TOKEN_FIELDS = {"input", "output", "training"}
MAX_INT = (1 << 53) - 1  # Integers that round-trip through the browser.
MAX_BODY = 256 * 1024
RUN_PATH = re.compile(r"/api/runs/([a-f0-9]{32})(?:/(log|finish|series|output|image))?")
LOG_URI = re.compile(r"gs://([a-z0-9][a-z0-9._-]{1,61}[a-z0-9])/(\S{1,1024})")
LOCAL_LOG = re.compile(r"local:([A-Za-z0-9][A-Za-z0-9._-]{0,199})")
MAX_CHUNK = 1 << 20  # bytes of a log returned per request
MAX_LOG = 32 * 2**20  # bytes of a stored log served, from the end
DATASET_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
DATASET_PATH = re.compile(r"/api/datasets/([A-Za-z0-9][A-Za-z0-9._-]{0,127})")
MAX_RUN_DATASETS = 32
MAX_ERROR = 20000  # characters of failure text kept, from the end, where a traceback ends
MAX_LINKS = 10
LINK_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}")
MAX_IMAGES = 32
MAX_IMAGE = 32 * 2**20  # bytes; a larger picture is refused, not cut
IMAGE_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._/-]{0,79}")
# Only raster types a browser draws without running anything; SVG can carry script.
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".webp": "image/webp", ".gif": "image/gif"}


class Client:
    def __init__(self, url=None):
        self.url = (url or os.getenv("RUNTRACK_URL", "http://127.0.0.1:8765")).rstrip("/")

    def _post(self, path, data):
        req = Request(self.url + path, json.dumps(data, allow_nan=False).encode(),
                      {"Content-Type": "application/json"}, method="POST")
        try:
            with urlopen(req, timeout=10) as response:
                return json.load(response)
        except HTTPError as exc:
            # Put the server's reason in the message, so "HTTP Error 400" says what was refused.
            try:
                detail = json.load(exc).get("error", "")
            except (ValueError, AttributeError):
                detail = ""
            if detail:
                exc.msg = f"{exc.msg}: {detail}"
            raise

    def start(self, project, name, *, model="", revision="", config=None, datasets=None,
              links=None, images=None):
        """Start a run. `datasets` names registered datasets the run uses; `links` maps labels to
        http(s) URLs shown with the run, such as its job log or Slack thread; `images` maps labels
        to pictures in Cloud Storage (gs://bucket/object.png), shown with the run."""
        run = self._post("/api/runs", dict(project=project, name=name, model=model,
                                          revision=revision, config={} if config is None else config,
                                          datasets=[] if datasets is None else datasets,
                                          links={} if links is None else links,
                                          images={} if images is None else images))
        return Run(self, run["id"])

    def dataset(self, name, uri, *, description="", license="", size_bytes=None, files=None,
                metadata=None):
        """Register a dataset, or replace the entry with this name. Runtrack stores only the
        pointer and facts about the data, not the data."""
        return self._post("/api/datasets", dict(
            name=name, uri=uri, description=description, license=license, size_bytes=size_bytes,
            files=files, metadata={} if metadata is None else metadata))


class Run:
    def __init__(self, client, run_id):
        self.client, self.id = client, run_id

    def log(self, step, *, metrics=None, tokens=None):
        """Log scalars and/or per-step token deltas. Re-logging a key replaces it."""
        self.client._post(f"/api/runs/{self.id}/log",
                          dict(step=step, metrics={} if metrics is None else metrics,
                               tokens={} if tokens is None else tokens))

    def finish(self, status="completed", *, error="", links=None, log="", images=None):
        """End the run. `error` says why it failed (the end of a traceback or log is kept);
        `links` adds labelled URLs; `log` points at the full output (local:NAME or
        gs://bucket/object), served at /api/runs/ID/output; `images` adds labelled pictures in
        Cloud Storage (gs://bucket/object.png, .jpg, .webp or .gif), served at
        /api/runs/ID/image?label=LABEL. Finishing again with the same status only adds those."""
        body = {"status": status, "error": error, "links": {} if links is None else links,
                "images": {} if images is None else images}
        if log:
            body["log"] = log
        self.client._post(f"/api/runs/{self.id}/finish", body)


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class APIError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def text(value, field, *, required=False, limit=250):
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise APIError(f"{field} must be a {'nonempty ' if required else ''}string up to {limit} characters")
    return value


def optional_integer(value, field):
    return None if value is None else integer(value, field)


def dataset_name(value):
    if not isinstance(value, str) or not DATASET_NAME.fullmatch(value):
        raise APIError("Dataset names are 1–128 letters, digits, '.', '_' or '-', starting with a letter or digit")
    return value


def links_field(value, existing=None):
    """Labelled http(s) links, merged over `existing`; rendered as links on the dashboard, so other
    schemes, which could run script, are refused."""
    links = dict(existing or {})
    for label, url in object_field(value, "links").items():
        if not LINK_LABEL.fullmatch(label):
            raise APIError("Link labels are 1–40 letters, digits, spaces, '.', '_' or '-'")
        if not isinstance(url, str) or len(url) > 2000 or not re.fullmatch(r"https?://[^\s]+", url):
            raise APIError("Links must be http or https URLs up to 2000 characters")
        links[label] = url
    if len(links) > MAX_LINKS:
        raise APIError(f"A run holds at most {MAX_LINKS} links")
    return links


def image_type(uri):
    return IMAGE_TYPES.get(os.path.splitext(uri)[1].lower())


def images_field(value, existing=None):
    """Labelled pictures kept in Cloud Storage, merged over `existing`. Only the pointer is stored;
    the server fetches the picture with --gcs-token-file when the dashboard shows it."""
    images = dict(existing or {})
    for label, uri in object_field(value, "images").items():
        if not IMAGE_LABEL.fullmatch(label):
            raise APIError("Image labels are 1–80 letters, digits, spaces, '.', '_', '-' or '/'")
        if not isinstance(uri, str) or not LOG_URI.fullmatch(uri) or image_type(uri) is None:
            raise APIError("Images must be gs://bucket/object URIs ending .png, .jpg, .jpeg, .webp "
                           "or .gif")
        images[label] = uri
    if len(images) > MAX_IMAGES:
        raise APIError(f"A run holds at most {MAX_IMAGES} images")
    return images


def log_field(value):
    """Where the run's output is: local:NAME, a file in the server's --log-dir that may still be
    growing, or gs://bucket/object (gzip if it ends in .gz) once archived."""
    if value == "":
        return ""
    if not isinstance(value, str) or not (LOG_URI.fullmatch(value) or LOCAL_LOG.fullmatch(value)):
        raise APIError("log must be local:NAME or a gs://bucket/object URI")
    return value


def log_slice(server, uri, offset, tail):
    """Bytes of a run's output from `offset` (or its last `tail` bytes), at most MAX_CHUNK, and
    the offset to ask for next. A local log is read as it grows, so polling shows it live."""
    local = LOCAL_LOG.fullmatch(uri)
    if local:
        if not server.log_dir:
            raise APIError("This server cannot read local logs (no --log-dir)", 503)
        path = Path(server.log_dir) / local[1]
        with path.open("rb") as file:
            size = path.stat().st_size
            start = max(0, size - tail) if tail is not None else min(offset, size)
            file.seek(start)
            data = file.read(MAX_CHUNK)
        return data, start + len(data)
    if not server.gcs_token_file:
        raise APIError("This server cannot read stored logs (no --gcs-token-file)", 503)
    data = read_log(uri, server.gcs_token_file)
    start = max(0, len(data) - tail) if tail is not None else min(offset, len(data))
    return data[start:start + MAX_CHUNK], start + len(data[start:start + MAX_CHUNK])


def gcs_open(uri, token_file):
    """Open gs://bucket/object for reading with the access token in token_file (refreshed by the
    host)."""
    bucket, name = LOG_URI.fullmatch(uri).groups()
    token = Path(token_file).read_text().strip()
    request = Request(f"https://storage.googleapis.com/storage/v1/b/{bucket}/o/{quote(name, safe='')}"
                      "?alt=media", headers={"Authorization": f"Bearer {token}"})
    return urlopen(request, timeout=30)


def read_log(uri, token_file):
    """The end of a log kept in Cloud Storage, unzipped. Only the last MAX_LOG bytes are
    returned."""
    with gcs_open(uri, token_file) as response:
        stream = gzip.GzipFile(fileobj=response) if uri.endswith(".gz") else response
        tail, size = deque(), 0
        while chunk := stream.read(1 << 20):
            tail.append(chunk)
            size += len(chunk)
            while size - len(tail[0]) >= MAX_LOG:
                size -= len(tail.popleft())
    return b"".join(tail)[-MAX_LOG:]


def read_image(uri, token_file):
    """A picture kept in Cloud Storage, whole. One over MAX_IMAGE bytes is refused, since a cut
    picture is a broken one."""
    with gcs_open(uri, token_file) as response:
        data = response.read(MAX_IMAGE + 1)
    if len(data) > MAX_IMAGE:
        raise APIError(f"The image is larger than {MAX_IMAGE >> 20} MiB", 502)
    return data


def error_field(value):
    if not isinstance(value, str):
        raise APIError("error must be a string")
    return value[-MAX_ERROR:]


def integer(value, field):
    if type(value) is not int or not 0 <= value <= MAX_INT:
        raise APIError(f"{field} must be an integer between 0 and {MAX_INT}")
    return value


def object_field(value, field):
    if not isinstance(value, dict):
        raise APIError(f"{field} must be a JSON object")
    return value


def strict_float(raw):
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError("nonfinite number")
    return value


def reject_constant(raw):
    raise ValueError(f"invalid JSON constant: {raw}")


@contextmanager
def connect(path):
    db = sqlite3.connect(path, timeout=15)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA foreign_keys = ON")
        with db:
            yield db
    finally:
        db.close()


def get_run(db, run_id):
    row = db.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
    if row is None:
        raise APIError("Run not found", 404)
    return dict(row)


def create_run(db, data):
    datasets = data.get("datasets", [])
    if not isinstance(datasets, list) or len(datasets) > MAX_RUN_DATASETS:
        raise APIError(f"datasets must be a list of up to {MAX_RUN_DATASETS} dataset names")
    datasets = sorted({dataset_name(name) for name in datasets})
    run = {
        "id": uuid4().hex,
        "project": text(data.get("project"), "project", required=True),
        "name": text(data.get("name"), "name", required=True),
        "model": text(data.get("model", ""), "model"),
        "revision": text(data.get("revision", ""), "revision"),
        "config": json.dumps(object_field(data.get("config", {}), "config")),
        "created_at": now(),
        "status": "running",
        "links": json.dumps(links_field(data.get("links", {}))),
        "log_uri": log_field(data.get("log", "")),
        "images": json.dumps(images_field(data.get("images", {}))),
    }
    db.execute("""INSERT INTO runs(id, project, name, model, revision, config, created_at, status, links,
                                   log_uri, images)
                  VALUES (:id, :project, :name, :model, :revision, :config, :created_at, :status,
                          :links, :log_uri, :images)""", run)
    for name in datasets:
        if db.execute("SELECT 1 FROM datasets WHERE name = ?", (name,)).fetchone() is None:
            raise APIError(f"Unknown dataset: {name}; register it first", 404)
        db.execute("INSERT INTO run_datasets(run_id, dataset) VALUES (?, ?)", (run["id"], name))
    return {"id": run["id"]}


def upsert_dataset(db, data):
    row = {
        "name": dataset_name(data.get("name")),
        "uri": text(data.get("uri"), "uri", required=True, limit=1000),
        "description": text(data.get("description", ""), "description", limit=4000),
        "license": text(data.get("license", ""), "license"),
        "size_bytes": optional_integer(data.get("size_bytes"), "size_bytes"),
        "files": optional_integer(data.get("files"), "files"),
        "metadata": json.dumps(object_field(data.get("metadata", {}), "metadata")),
        "updated_at": now(),
    }
    db.execute("""INSERT INTO datasets(name, uri, description, license, size_bytes, files, metadata, updated_at)
                  VALUES (:name, :uri, :description, :license, :size_bytes, :files, :metadata, :updated_at)
                  ON CONFLICT (name) DO UPDATE SET uri = excluded.uri, description = excluded.description,
                  license = excluded.license, size_bytes = excluded.size_bytes, files = excluded.files,
                  metadata = excluded.metadata, updated_at = excluded.updated_at""", row)
    return {"name": row["name"]}


def dataset_row(row):
    dataset = dict(row)
    dataset["metadata"] = json.loads(dataset["metadata"])
    return dataset


def list_datasets(db):
    rows = db.execute("""SELECT d.*, COUNT(rd.run_id) AS runs FROM datasets d
                         LEFT JOIN run_datasets rd ON rd.dataset = d.name
                         GROUP BY d.name ORDER BY d.name""").fetchall()
    return {"datasets": [dataset_row(r) for r in rows]}


def dataset_details(db, name):
    row = db.execute("SELECT * FROM datasets WHERE name = ?", (name,)).fetchone()
    if row is None:
        raise APIError("Dataset not found", 404)
    dataset = dataset_row(row)
    dataset["runs"] = [dict(r) for r in db.execute(
        """SELECT r.id, r.project, r.name, r.status, r.created_at FROM run_datasets rd
           JOIN runs r ON r.id = rd.run_id WHERE rd.dataset = ?
           ORDER BY r.created_at DESC LIMIT 100""", (name,))]
    return dataset


def log_step(db, run_id, data):
    step = integer(data.get("step"), "step")
    metrics = object_field(data.get("metrics", {}), "metrics")
    tokens = object_field(data.get("tokens", {}), "tokens")
    if len(metrics) > 128 or not tokens.keys() <= TOKEN_FIELDS or not (metrics or tokens):
        raise APIError("Provide 1–128 metrics and/or token fields: input, output, training")
    points = []
    for key, value in metrics.items():
        text(key, "metric name", required=True)
        if type(value) not in (int, float) or (type(value) is int and abs(value) > MAX_INT) or (
            type(value) is float and not math.isfinite(value)
        ):
            raise APIError("Metrics must be finite numbers; integers must be browser-safe")
        points.append((run_id, "metric", key, step, value))
    for key, value in tokens.items():
        points.append((run_id, "token", key, step, integer(value, key)))
    db.execute("BEGIN IMMEDIATE")
    if get_run(db, run_id)["status"] != "running":
        raise APIError("Run has already finished", 409)
    db.executemany("""INSERT INTO points(run_id, kind, name, step, value) VALUES (?, ?, ?, ?, ?)
                      ON CONFLICT (run_id, kind, name, step) DO UPDATE SET value = excluded.value""",
                   points)
    return {"ok": True}


def finish_run(db, run_id, data):
    """End a run, with an optional failure text, links and images. Finishing a finished run again
    with the same status keeps its first error and adds links and images, so a supervisor can
    attach a log link or renders after the run reported its own failure."""
    status = data.get("status", "completed")
    if status not in ("completed", "failed", "cancelled"):
        raise APIError("Invalid finish status")
    error = error_field(data.get("error", ""))
    log = log_field(data.get("log", ""))
    db.execute("BEGIN IMMEDIATE")
    run = get_run(db, run_id)
    current = run["status"]
    if current != "running" and current != status:
        raise APIError("Run has already finished with a different status", 409)
    links = json.dumps(links_field(data.get("links", {}), json.loads(run["links"])))
    images = json.dumps(images_field(data.get("images", {}), json.loads(run["images"])))
    if current == "running":
        db.execute("UPDATE runs SET status = ?, finished_at = ?, error = ?, links = ?, images = ?, "
                   "log_uri = CASE WHEN ? = '' THEN log_uri ELSE ? END WHERE id = ?",
                   (status, now(), error, links, images, log, log, run_id))
    else:
        db.execute("UPDATE runs SET error = CASE WHEN error = '' THEN ? ELSE error END, links = ?, "
                   "images = ?, log_uri = CASE WHEN ? = '' THEN log_uri ELSE ? END WHERE id = ?",
                   (error, links, images, log, log, run_id))
    return {"ok": True}


def run_details(db, run_id):
    run = get_run(db, run_id)
    run["config"] = json.loads(run["config"])
    run["links"] = json.loads(run["links"])
    run["images"] = json.loads(run["images"])
    run["metrics"] = [r[0] for r in db.execute(
        "SELECT DISTINCT name FROM points WHERE run_id = ? AND kind = 'metric' ORDER BY name", (run_id,)
    )]
    # Accumulate exact totals even when a long run exceeds SQLite's SUM integer range.
    totals = dict.fromkeys(sorted(TOKEN_FIELDS), 0)
    for name, value in db.execute("SELECT name, value FROM points WHERE run_id = ? AND kind = 'token'",
                                  (run_id,)):
        totals[name] += value
    run["tokens"] = {name: str(total) for name, total in totals.items()}
    run["datasets"] = [r[0] for r in db.execute(
        "SELECT dataset FROM run_datasets WHERE run_id = ? ORDER BY dataset", (run_id,))]
    return run


class Handler(BaseHTTPRequestHandler):
    def reply(self, data, status=200, mime="application/json; charset=utf-8", headers=None):
        body = data if isinstance(data, bytes) else json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        for name, value in {"Cache-Control": "no-store", **(headers or {})}.items():
            self.send_header(name, value)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
                         "img-src 'self'; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def dispatch(self, write=False):
        try:
            if self.server.loopback_only:
                host = urlsplit("//" + self.headers.get("Host", "")).hostname
                if host not in ("localhost", "127.0.0.1"):
                    raise APIError("Unexpected Host header", 403)
            url = urlsplit(self.path)
            query = parse_qs(url.query)
            if not write and url.path in ("/", "/app.js", "/style.css"):
                name, mime = {
                    "/": ("index.html", "text/html"),
                    "/app.js": ("app.js", "text/javascript"),
                    "/style.css": ("style.css", "text/css"),
                }[url.path]
                return self.reply(Path(__file__).with_name(name).read_bytes(), mime=mime + "; charset=utf-8")
            match = RUN_PATH.fullmatch(url.path)
            dataset = DATASET_PATH.fullmatch(url.path)
            if url.path not in ("/api/runs", "/api/datasets", "/api/projects") and not match and not dataset:
                raise APIError("Not found", 404)
            with connect(self.server.db_path) as db:
                if url.path == "/api/projects":
                    if write:
                        raise APIError("Method not allowed", 405)
                    rows = db.execute("""SELECT project AS name, COUNT(*) AS runs,
                                                MAX(created_at) AS latest FROM runs
                                         GROUP BY project ORDER BY latest DESC""").fetchall()
                    result, status = {"projects": [dict(r) for r in rows]}, 200
                elif url.path == "/api/datasets" or dataset:
                    if write and not dataset:
                        result, status = upsert_dataset(db, self.json_body()), 200
                    elif write:
                        raise APIError("Method not allowed", 405)
                    elif dataset:
                        result, status = dataset_details(db, dataset[1]), 200
                    else:
                        result, status = list_datasets(db), 200
                elif write:
                    data = self.json_body()
                    if not match:
                        result, status = create_run(db, data), 201
                    elif match[2] in ("log", "finish"):
                        action = log_step if match[2] == "log" else finish_run
                        result, status = action(db, match[1], data), 200
                    else:
                        raise APIError("Method not allowed", 405)
                elif not match:
                    offset = integer(int(query.get("offset", ["0"])[0]), "offset")
                    project = query.get("project", [""])[0]
                    rows = db.execute("""SELECT id, project, name, model, revision, status, created_at,
                                                finished_at FROM runs WHERE (? = '' OR project = ?)
                                         ORDER BY created_at DESC, id DESC LIMIT 101 OFFSET ?""",
                                      (project, project, offset)).fetchall()
                    result = {"runs": [dict(r) for r in rows[:100]],
                              "next_offset": offset + 100 if len(rows) > 100 else None}
                    status = 200
                elif not match[2]:
                    result, status = run_details(db, match[1]), 200
                elif match[2] == "output":
                    uri = get_run(db, match[1])["log_uri"]
                    if not uri:
                        raise APIError("This run has no log", 404)
                    offset = integer(int(query.get("offset", ["0"])[0]), "offset")
                    tail = query.get("tail", [None])[0]
                    tail = None if tail is None else integer(int(tail), "tail")
                    try:
                        body, end = log_slice(self.server, uri, offset, tail)
                    except FileNotFoundError:
                        raise APIError("The log is not there yet, or has expired", 404)
                    except OSError as exc:
                        raise APIError(f"Could not read the log: {exc}", 502)
                    return self.reply(body, mime="text/plain; charset=utf-8",
                                      headers={"X-Log-Offset": str(end)})
                elif match[2] == "image":
                    label = text(query.get("label", [""])[0], "label", required=True, limit=80)
                    uri = json.loads(get_run(db, match[1])["images"]).get(label)
                    if uri is None:
                        raise APIError("This run has no image with that label", 404)
                    if not self.server.gcs_token_file:
                        raise APIError("This server cannot read stored images (no --gcs-token-file)", 503)
                    try:
                        body = read_image(uri, self.server.gcs_token_file)
                    except HTTPError as exc:
                        if exc.code == 404:
                            raise APIError("The image is not in storage", 404)
                        raise APIError(f"Could not read the image: {exc}", 502)
                    except OSError as exc:
                        raise APIError(f"Could not read the image: {exc}", 502)
                    return self.reply(body, mime=image_type(uri),
                                      headers={"Cache-Control": "private, max-age=300"})
                elif match[2] == "series":
                    metric = text(query.get("metric", [""])[0], "metric", required=True)
                    get_run(db, match[1])
                    rows = db.execute("""SELECT step, value FROM points
                                         WHERE run_id = ? AND kind = 'metric' AND name = ?
                                         ORDER BY step DESC LIMIT 2001""", (match[1], metric)).fetchall()
                    result = {"points": [list(row) for row in reversed(rows[:2000])],
                              "truncated": len(rows) > 2000}
                    status = 200
                else:
                    raise APIError("Method not allowed", 405)
            self.reply(result, status)
        except APIError as exc:
            self.reply({"error": str(exc)}, exc.status)
        except (ValueError, RecursionError):
            self.reply({"error": "Invalid request values or JSON"}, 400)
        except (TimeoutError, BrokenPipeError, ConnectionResetError):
            pass
        except sqlite3.OperationalError:
            self.log_error("Database operation failed")
            self.reply({"error": "Database unavailable"}, 503)

    def json_body(self):
        if self.headers.get_content_type() != "application/json":
            raise APIError("Expected application/json", 415)
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= MAX_BODY:
            raise APIError("Body must be between 1 byte and 256 KiB", 413)
        return object_field(json.loads(self.rfile.read(length).decode("utf-8"),
                                       parse_float=strict_float, parse_constant=reject_constant),
                            "request")

    def setup(self):
        self.request.settimeout(30)
        super().setup()

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch(write=True)


def make_server(host, port, db_path, gcs_token_file=None, log_dir=None):
    with connect(db_path) as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript("""
            CREATE TABLE IF NOT EXISTS runs (
                id TEXT PRIMARY KEY, project TEXT NOT NULL, name TEXT NOT NULL,
                model TEXT NOT NULL, revision TEXT NOT NULL, config TEXT NOT NULL,
                created_at TEXT NOT NULL, status TEXT NOT NULL, finished_at TEXT
            );
            CREATE INDEX IF NOT EXISTS runs_created ON runs(created_at DESC, id DESC);
            CREATE INDEX IF NOT EXISTS runs_project_created ON runs(project, created_at DESC, id DESC);
            CREATE TABLE IF NOT EXISTS points (
                run_id TEXT NOT NULL REFERENCES runs(id),
                kind TEXT NOT NULL, name TEXT NOT NULL, step INTEGER NOT NULL, value NOT NULL,
                PRIMARY KEY (run_id, kind, name, step)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS datasets (
                name TEXT PRIMARY KEY, uri TEXT NOT NULL, description TEXT NOT NULL,
                license TEXT NOT NULL, size_bytes INTEGER, files INTEGER, metadata TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS run_datasets (
                run_id TEXT NOT NULL REFERENCES runs(id),
                dataset TEXT NOT NULL REFERENCES datasets(name),
                PRIMARY KEY (run_id, dataset)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS run_datasets_dataset ON run_datasets(dataset);
        """)
        # Columns added after the first release; CREATE TABLE IF NOT EXISTS leaves old tables as
        # they are.
        columns = {row[1] for row in db.execute("PRAGMA table_info(runs)")}
        for column, definition in (("error", "TEXT NOT NULL DEFAULT ''"),
                                   ("links", "TEXT NOT NULL DEFAULT '{}'"),
                                   ("log_uri", "TEXT NOT NULL DEFAULT ''"),
                                   ("images", "TEXT NOT NULL DEFAULT '{}'")):
            if column not in columns:
                db.execute(f"ALTER TABLE runs ADD COLUMN {column} {definition}")
    server = ThreadingHTTPServer((host, port), Handler)
    server.db_path = db_path
    server.loopback_only = server.server_address[0] == "127.0.0.1"
    server.gcs_token_file = gcs_token_file
    server.log_dir = log_dir
    return server


def import_datasets(path, client):
    """Register every [datasets.NAME] table in a TOML manifest; keys match Client.dataset()."""
    manifest = tomllib.loads(path.read_text())
    for name, fields in manifest["datasets"].items():
        client.dataset(name, **fields)
        print(f"registered {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--db", type=Path, default=Path("runs.sqlite3"))
    parser.add_argument("--import-datasets", type=Path, metavar="TOML",
                        help="register each [datasets.NAME] table with a running server, then exit")
    parser.add_argument("--url", help="server for --import-datasets (default: RUNTRACK_URL or local)")
    parser.add_argument("--gcs-token-file", type=Path,
                        help="file holding a Cloud Storage access token, to serve runs' stored logs")
    parser.add_argument("--log-dir", type=Path,
                        help="folder of live run logs, named by runs' local:NAME log pointers")
    args = parser.parse_args()
    if args.import_datasets:
        import_datasets(args.import_datasets, Client(args.url))
        return
    with make_server(args.host, args.port, args.db, args.gcs_token_file, args.log_dir) as server:
        print(f"Runtrack listening at http://{args.host}:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
