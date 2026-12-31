---
version: 1
slug: "index-html"
primary_target: "index.html"
related_targets: ["app.js","style.css"]
---

# Dashboard (index.html, app.js, style.css)

Scope: the whole Runtrack dashboard. Mode: Operate.

Audience and job: researchers checking a run's status and failure from a chat link (often on a phone), comparing metrics across seeds and arms on desktop, viewing a render job's images, and finding where a dataset lives. Constraints: no build step, no third-party front-end code, CSP same-origin only, query-string state (`?run=`) must keep working.

## Direction contract

seed: none (pinned) — the user chose the category standard, sitting alongside Weights & Biases.

THESIS: An app shell, not a scrolling report. Runs live in a persistent left list; the selected run, or up to four compared runs, fill a tabbed workspace. Refuses the old stacked page where runs, datasets and comparison scroll one after another.

OWN-WORLD: Charcoal top bar with the wordmark and Runs/Datasets views; cool light-grey work ground; white panels with one hairline border, 8px radius; dense 14px system type with tabular numerals; monospace only for ids, URIs, config values and logs. Four run colours (blue, orange, green, purple) as series and selection swatches. Status: running blue with a soft pulse, completed green, failed red, cancelled grey.

STORY: Open a link, see the run's status, timing and failure reason at the top, then its charts, images, log and config one tab away.

FIRST VIEWPORT: Desktop: top bar; left list of runs with status dot, name, project and age, project picker and search; workspace with run header (status, name, project, model, started, duration, links) and tabs Overview, Charts, Media, Logs, Config. Phone: the list, and a run opens full-screen with a back control.

SIGNATURE: Synchronised crosshair across every chart panel: hover one step and every panel marks it and reads out each run's value.

REACH: Compare mode reuses the same panels overlaid, plus a summary table with config differences; Datasets is a searchable full-width table with expandable rows.
