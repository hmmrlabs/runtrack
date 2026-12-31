# Runtrack

An MIT-licensed, self-hosted experiment tracker for open-weight model runs. No SaaS account, GPU, or Python dependencies required. Runtrack tracks counts you supply; it doesn't load weights, tokenize text, or collect prompts or completions automatically.

## Quick start

Install [uv](https://docs.astral.sh/uv/getting-started/installation/), then run from the `runtrack` folder. The project uses Python 3.11+ and has no third-party Python dependencies. `uv run` creates and syncs the project environment automatically.

```sh
uv run --locked runtrack.py --db runs.sqlite3
```

Open <http://127.0.0.1:8765>. In another terminal, run `uv run --locked demo.py`, then refresh the dashboard to see two sample runs. Filter by exact project name and select up to four runs to compare.

## Use from training or evaluation code

Put `runtrack.py` on your Python import path. Only that file is needed on a client machine.

```python
from runtrack import Client

run = Client().start(
    "finetune", "baseline",
    model="Qwen/Qwen2.5-7B",
    revision="replace-with-model-commit",
    config={"lr": 2e-5, "seed": 42},
)
# Call at your logging interval with counts for that interval, not running totals.
run.log(100, metrics={"loss": 1.23, "tokens_per_second": 945},
        tokens={"training": 32768})
run.log(101, metrics={"eval_accuracy": 0.74},
        tokens={"input": 512, "output": 128})
run.finish()  # Also accepts "failed" or "cancelled".
# On failure, say why and link to the details; the dashboard shows both with the run:
# run.finish("failed", error=traceback.format_exc(), links={"log": "https://..."})
```

- A run's output stays out of the database; the run keeps only a pointer, `log`, accepted by `start` and `finish`. `local:NAME` names a file in the server's `--log-dir` that may still be growing; `gs://bucket/object` (gzipped if it ends in `.gz`) is read with the access token in `--gcs-token-file` (kept fresh by something else), up to its last 32 MiB. A later finish can swap the pointer, for example to the archived copy once a job ends.
- `GET /api/runs/ID/output?offset=N` returns the output from byte N (at most 1 MiB) and the next offset in `X-Log-Offset`; `?tail=N` returns the last N bytes. The dashboard's log panel uses this to show a running run's output live, polling every 2 seconds, with progress-bar redraws collapsed. Expire old logs with the bucket's lifecycle rules.
- A failed run's `error` keeps its last 20,000 characters, where a traceback ends. `links` maps up to 10 labels to http(s) URLs (also accepted by `Client.start`). Finishing a finished run again with the same status adds links and keeps the first error, so a job supervisor can attach a log or chat link after the run reported its own failure.

- Training tokens are counted separately from inference input and output. Decide whether training counts mean non-padding tokens or only loss-bearing tokens, record that choice in config, and use it consistently.
- Points are keyed by run, step, and field. Logging the same field at the same step replaces its prior value, so a retry during an active run doesn't double count. Other fields at the same step are untouched. Use a single writer per run (such as rank 0 with aggregated counts).
- Token totals always include all logged steps. Charts show the latest 2,000 points per run/metric; earlier points stay in SQLite.
- Use `Client(url=...)` or `RUNTRACK_URL` to change the server address. The client logs synchronously; log at intervals rather than on every batch for fast loops.

## Images

A run can show pictures, such as renders, contact sheets or sample predictions. Keep them in Cloud Storage and attach a labelled pointer; the database stores only the pointer.

```python
run.finish(images={
    "clip01/contact sheet": "gs://your-bucket/renders/clip01/contact_sheet.png",
    "clip02/frame 12": "gs://your-bucket/renders/clip02/0012.jpg",
})
```

- `images` is accepted by `start` and `finish`, merged like `links`, so a finished run can gain images by finishing again with the same status. A run holds up to 32.
- Pointers are `gs://bucket/object` ending `.png`, `.jpg`, `.jpeg`, `.webp` or `.gif`. SVG is refused because it can carry script. Labels are 1–80 letters, digits, spaces, `.`, `_`, `-` or `/`.
- `GET /api/runs/ID/image?label=LABEL` fetches the picture with the token in `--gcs-token-file` and serves it whole, up to 32 MiB; a larger one is refused rather than cut. The dashboard shows a run's images in a grid; click one to open it full size.

## Link to runs

The dashboard keeps the runs being compared in its address: `/?run=<id>` opens one run (its
status, error, links and live log) and `/?run=<id1>,<id2>` compares up to four. Copy the address
to share a comparison, or build the link from a run id to post elsewhere.

## Datasets

Register where each dataset lives so runs can name what they used. Runtrack stores the pointer and facts you supply (location, size, file count, license, free-form metadata such as checksums or access notes), never the data.

```python
client = Client()
client.dataset("isbi14", "gs://your-bucket/isbi14/", license="unstated", files=9,
               metadata={"source": "https://example.org/isbi14", "checksums": "SHA256SUMS"})
run = client.start("finetune", "baseline", datasets=["isbi14"])
```

Registering an existing name replaces its entry. Starting a run with an unregistered dataset fails. Keep a team manifest in TOML, one `[datasets.NAME]` table per dataset with the same keys as `Client.dataset()`, and load it into a running server with `uv run --locked runtrack.py --import-datasets datasets.toml`. Keep a manifest of private locations out of public repositories. The dashboard lists datasets with the runs that used them; `GET /api/datasets` and `GET /api/datasets/NAME` return the same as JSON.

## Share with the team

Run one server on an always-on team host, with the SQLite file on a persistent local disk. The server listens on loopback by default and has **no built-in authentication, TLS, or per-project permissions**. Don't expose its port publicly. If teammates and experiment machines have SSH access, they can forward the port from their machines:

```sh
ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 user@tracker-host
```

Then point both the client and browser at their local `127.0.0.1:8765`. Everyone with access can read and write all projects. For wider access, put the service behind an authenticated HTTPS proxy that sends `Host: 127.0.0.1` upstream. Don't put credentials or raw private examples in run config. To back up a live database, use SQLite's backup API or the `sqlite3` CLI's `.backup` command rather than copying the live main file alone.

This MVP covers run metadata, scalar charts, token totals, status, and pointers to logs and images. It does not store checkpoints, datasets, or other artifacts.

For the proposed W&B SDK adapter, see the [compatibility plan](wandb-compatibility.md). The current client is not a drop-in replacement for `wandb`.

## Tests

```sh
uv run --locked python -m unittest -v
```
