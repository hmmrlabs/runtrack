# Runtrack: proposed W&B SDK compatibility

Reviewed the W&B v0.32.0 SDK source and API docs. This is a proposed contract, not an implemented adapter. No team training scripts were available in this workspace to validate which calls they use.

**Goal:** let scalar-only training scripts switch to `import runtrack as wandb` with minimal edits. Keep the existing `Client.start()` API intact. Do not install a package named `wandb` or claim compatibility with W&B's server protocol.

| Surface | First release |
| --- | --- |
| `wandb.init(project=..., name=..., config=...)` | Return a run; accept an initial config dict and persist it. Expose `run.id`, `run.name`, `run.project`, `run.step`, and the active `wandb.run`. Support one active run per process as the initial scope. |
| `run.config` and `wandb.config` | Support dict-like reads and `.update()` after init; persist updates and reject conflicting values unless explicitly allowed. Defer config files and more elaborate config sources until needed. |
| `run.log(data, step=None, commit=None)` and `wandb.log(...)` | Flat finite numeric scalars first; preserve slash-separated names such as `train/loss`. Match step behavior below. Reject unsupported payloads with a clear error. |
| `run.finish(exit_code=None)` and `wandb.finish(...)` | Flush pending metrics, mark success for zero or omitted code and failure for nonzero, and clear the active run. `with wandb.init(...) as run:` finishes on normal and exceptional exit without suppressing the training exception. Don't imply hard-crash recovery or background sync. |
| `run.summary` and `define_metric()` | Next priorities: persist latest value per metric and explicit summary overrides; let users plot loss or accuracy against cumulative training tokens. Confirm usage before implementing aggregation options. |

## Step behavior to match

- Start at step `0`. An implicit step commits by default; an explicit `step=N` does not.
- `commit=False` lets calls contribute fields to the same pending row. `commit=True` writes it and advances the cursor. Jumping to a higher explicit step flushes the pending row; logging to an older step warns and drops that record.
- Finishing flushes the final pending row. Runtrack's native API currently allows past-step upserts, so enforce W&B-style behavior in the compatibility adapter rather than changing the native API.

## Token tracking

Keep model/revision and per-interval training, inference input, and inference output counts as Runtrack-native features. Don't infer token totals from arbitrary W&B metric names: `tokens_seen` might be a cumulative counter rather than a delta. Provide a separate, explicit way to record deltas. A cumulative tokens metric can still be logged as a scalar for use as a chart axis.

## Acceptance tests

- Run one script using module-level calls and one using a context-managed `Run`, against a local Runtrack server.
- Verify separate implicit rows, merged partial rows, explicit-step jumps, older-step warnings without history changes, and final flush on normal and exceptional exit.
- Verify config updates persist; unsupported options and non-scalar payloads fail visibly instead of being ignored. Verify token totals do not sum cumulative chart metrics.
- Before promising framework compatibility, test against the team's actual script or callback. Resume and user-set run IDs, offline/disabled modes, multi-run behavior, artifacts, media, sweeps, and the Public API are out of scope until a real caller needs them.

References: [init](https://docs.wandb.ai/models/ref/python/functions/init), [Run](https://docs.wandb.ai/models/ref/python/experiments/run), [summary](https://docs.wandb.ai/models/track/log/log-summary), [custom axes](https://docs.wandb.ai/models/track/log/customize-logging-axes), [v0.32.0 history handler](https://github.com/wandb/wandb/blob/v0.32.0/core/internal/stream/handler.go#L1046).
