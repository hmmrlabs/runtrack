# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

A small research team running experiments on one shared GPU host. They open Runtrack in two scenes: on a desktop to compare runs across seeds and arms, and on a phone from a chat link to check whether a job is running, finished or failed, and why.

## Product Purpose

Runtrack is a self-hosted experiment tracker. It records runs (status, config, scalar metrics, token counts, failure reason, links), points at each run's log and images in object storage, and registers where datasets live. Success: a person reaches the answer to "how is this run doing", "which arm is better" or "where is that dataset" in seconds, without scrolling through every other run.

## Positioning

A single-file, dependency-free tracker the team hosts itself. It stores pointers and facts, never the data, logs or pictures themselves, and it refuses rather than guesses (bad links, oversize images, unknown datasets).

## Operating Context

- Runs are started and finished by training, evaluation and rendering jobs through a small Python client or the HTTP API; a job queue may attach the log pointer.
- Links to a run (`/?run=<id>`, or several ids to compare) are posted in chat and opened on phones; they must survive a sign-in redirect, so state lives in the query string.
- Logs may still be growing (live tail) or archived in Cloud Storage. Images are fetched from Cloud Storage on demand.
- Served behind an authenticating proxy; the page's CSP allows only same-origin scripts, styles, images and requests.

## Capabilities and Constraints

- Runs: list (100 per page, filter by project), detail, metric series (latest 2,000 points per metric), live or stored log, images, links, datasets used, config, token totals.
- Compare up to four runs.
- Datasets: list and detail with the runs that used them.
- No delete, no authentication, no artifact storage.
- No build step and no third-party front-end dependencies: `index.html`, `app.js` and `style.css` are served as files.

## Brand Commitments

Name: Runtrack. MIT-licensed. No logo or palette committed.

## Product Principles

1. The run is the unit: every view leads to a run and a run link opens straight to it.
2. State first: running, failed and why are visible before anything else.
3. Show only what exists: no empty panels for metrics, images or logs a run does not have.
4. Pointers, not copies: show where data lives and what it is, never pretend to hold it.
