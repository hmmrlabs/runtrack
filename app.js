"use strict";

const el = (id) => document.getElementById(id);
const node = (tag, text) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  return n;
};
const selected = new Set();
const colors = ["#1d56a8", "#b24020", "#147246", "#882b87"];
let offset = 0, nextOffset = null, project = "", listVersion = 0, comparisonVersion = 0, chartVersion = 0;

// Runs to compare live in the address, as ?run=ID[,ID...], so a link (from Slack, say) opens
// those runs and the address can be copied to share the current comparison.
const runId = /^[a-f0-9]{32}$/;
const linked = (new URLSearchParams(location.search).get("run") || "").split(",").filter((id) => runId.test(id));
for (const id of linked.slice(0, colors.length)) selected.add(id);

function syncAddress() {
  const url = new URL(location.href);
  if (selected.size) url.searchParams.set("run", [...selected].join(","));
  else url.searchParams.delete("run");
  history.replaceState(null, "", url);
}

async function api(path) {
  const response = await fetch(path);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || response.statusText);
  return body;
}

async function listRuns() {
  const seq = ++listVersion;
  el("prev").disabled = el("next").disabled = true;
  try {
    const params = new URLSearchParams({ project, offset });
    const data = await api(`/api/runs?${params}`);
    if (seq !== listVersion) return;
    const rows = data.runs.map((run) => {
      const tr = node("tr");
      const cell = node("td");
      const box = node("input");
      box.type = "checkbox";
      box.setAttribute("aria-label", `Compare ${run.project} / ${run.name}`);
      box.dataset.run = run.id;
      box.checked = selected.has(run.id);
      box.disabled = selected.size >= colors.length && !box.checked;
      box.addEventListener("change", () => {
        if (box.checked) selected.add(run.id);
        else selected.delete(run.id);
        for (const other of el("runs").querySelectorAll("input")) {
          other.disabled = selected.size >= colors.length && !other.checked;
        }
        compare();
      });
      cell.append(box);
      tr.append(cell, node("td", run.name), node("td", run.project), node("td", run.model || "—"),
        node("td", run.status), node("td", new Date(run.created_at).toLocaleString()));
      return tr;
    });
    if (!rows.length) {
      const row = node("tr"), cell = node("td", "No runs found.");
      cell.colSpan = 6;
      row.append(cell);
      rows.push(row);
    }
    el("runs").replaceChildren(...rows);
    nextOffset = data.next_offset;
    el("prev").disabled = offset === 0;
    el("next").disabled = nextOffset === null;
  } catch (err) {
    if (seq === listVersion) {
      const row = node("tr"), cell = node("td", `Could not load runs: ${err.message}`);
      cell.colSpan = 6;
      row.append(cell);
      el("runs").replaceChildren(row);
    }
  }
}

const bytes = (n) => {
  if (n === null) return "—";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = n > 0 ? Math.min(units.length - 1, Math.floor(Math.log10(n) / 3)) : 0;
  return `${(n / 1000 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[i]}`;
};

async function listDatasets() {
  try {
    const { datasets } = await api("/api/datasets");
    const rows = datasets.map((d) => {
      const tr = node("tr");
      const name = node("td");
      const more = node("details");
      more.append(node("summary", d.name), node("p", d.description || "No description."),
        node("pre", JSON.stringify(d.metadata, null, 2)));
      name.append(more);
      tr.append(name, node("td", d.uri), node("td", bytes(d.size_bytes)),
        node("td", d.files === null ? "—" : d.files.toLocaleString()), node("td", d.license || "—"),
        node("td", String(d.runs)));
      return tr;
    });
    if (!rows.length) {
      const row = node("tr"), cell = node("td", "No datasets registered.");
      cell.colSpan = 6;
      row.append(cell);
      rows.push(row);
    }
    el("datasets").replaceChildren(...rows);
  } catch (err) {
    const row = node("tr"), cell = node("td", `Could not load datasets: ${err.message}`);
    cell.colSpan = 6;
    row.append(cell);
    el("datasets").replaceChildren(row);
  }
}

function card(run) {
  const article = node("article");
  const tokenList = node("dl");
  for (const key of ["input", "output", "training"]) {
    tokenList.append(node("dt", `${key} tokens: `), node("dd", BigInt(run.tokens[key]).toLocaleString()));
  }
  const config = node("details");
  config.append(node("summary", "Config"), node("pre", JSON.stringify(run.config, null, 2)));
  const model = [run.model, run.revision].filter(Boolean).join(" @ ") || "Model not specified";
  const remove = node("button", "Remove from comparison");
  remove.type = "button";
  remove.onclick = () => { selected.delete(run.id); listRuns(); compare(); };
  const data = node("p", run.datasets.length ? `Datasets: ${run.datasets.join(", ")}` : "No datasets linked");
  const links = node("p");
  for (const [label, url] of Object.entries(run.links || {})) {
    const a = node("a", label);
    // The server accepts only http(s) URLs; check again before making one clickable.
    if (!/^https?:\/\//.test(url)) continue;
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    links.append(a, " ");
  }
  article.append(node("h3", `${run.project} / ${run.name}`), node("p", model), node("p", run.status));
  if (run.error) {
    const why = node("details");
    why.open = true;
    why.className = "error";
    why.append(node("summary", "Why it failed"), node("pre", run.error));
    article.append(why);
  }
  if (run.log_uri) {
    const full = node("a", "Raw log (last MiB)");
    full.href = `/api/runs/${run.id}/output?tail=1048576`;
    full.target = "_blank";
    full.rel = "noopener";
    links.append(full, " ");
  }
  if (links.childNodes.length) article.append(links);
  const images = Object.keys(run.images || {});
  if (images.length) article.append(gallery(run, images));
  if (run.log_uri) article.append(logView(run));
  article.append(data, tokenList, config, remove);
  return article;
}

// Pictures the run attached, such as renders or contact sheets. The server fetches each from
// storage; a click opens it full size.
function gallery(run, labels) {
  const view = node("details");
  view.className = "images";
  view.open = true;
  const grid = node("div");
  for (const label of labels) {
    const src = `/api/runs/${run.id}/image?${new URLSearchParams({ label })}`;
    const figure = node("figure"), link = node("a"), img = node("img");
    img.src = src;
    img.alt = label;
    img.loading = "lazy";
    img.decoding = "async";
    link.href = src;
    link.target = "_blank";
    link.rel = "noopener";
    link.append(img);
    figure.append(link, node("figcaption", label));
    grid.append(figure);
  }
  view.append(node("summary", `Images (${labels.length})`), grid);
  return view;
}

// Terminal output as a person would see it: a carriage return redraws the line (progress bars).
function screen(text) {
  return text.split("\n").map((line) => line.slice(line.lastIndexOf("\r", line.length - 2) + 1)).join("\n");
}

// The run's output, tailed live: fetch the last 64 KiB, then every 2 s whatever was appended, while
// the panel is open and on the page. Only the last 256 KiB is kept.
function logView(run) {
  const view = node("details");
  view.className = "log";
  const pre = node("pre");
  view.append(node("summary", run.status === "running" ? "Log (live)" : "Log"), pre);
  view.open = run.status === "running" || run.status === "failed";
  let text = "", offset = null, polling = false;
  const decoder = new TextDecoder();  // streaming, so a character split across chunks survives
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      while (view.open && view.isConnected) {
        const query = offset === null ? "tail=65536" : `offset=${offset}`;
        const response = await fetch(`/api/runs/${run.id}/output?${query}`);
        if (!response.ok) {
          pre.textContent = (await response.json()).error || response.statusText;
          break;
        }
        offset = Number(response.headers.get("X-Log-Offset"));
        const bytes = await response.arrayBuffer();
        const chunk = decoder.decode(bytes, { stream: true });
        if (chunk) {
          const follow = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
          text = (text + chunk).slice(-262144);
          pre.textContent = screen(text);
          if (follow) pre.scrollTop = pre.scrollHeight;
        }
        if (run.status !== "running" && !bytes.byteLength) break;
        await new Promise((done) => setTimeout(done, bytes.byteLength >= 1048576 ? 0 : 2000));
      }
    } finally {
      polling = false;
    }
  };
  view.addEventListener("toggle", poll);
  if (view.open) setTimeout(poll, 0);
  return view;
}

async function compare() {
  const seq = ++comparisonVersion;
  ++chartVersion;
  const oldMetric = el("metric").value;
  el("metric-control").hidden = true;
  el("metric").onchange = null;
  el("details").replaceChildren();
  el("chart").replaceChildren();
  el("chart-note").textContent = "";
  el("message").textContent = selected.size ? "Loading selected runs…" : "Select runs from the table.";
  syncAddress();
  if (!selected.size) return;
  try {
    const runs = await Promise.all([...selected].map((id) => api(`/api/runs/${id}`)));
    if (seq !== comparisonVersion) return;
    el("details").replaceChildren(...runs.map(card));
    const metrics = [...new Set(runs.flatMap((run) => run.metrics))].sort();
    el("message").textContent = metrics.length ? "" : "No scalar metrics logged yet.";
    if (!metrics.length) return;
    el("metric").replaceChildren(...metrics.map((metric) => new Option(metric, metric)));
    if (metrics.includes(oldMetric)) el("metric").value = oldMetric;
    el("metric-control").hidden = false;
    el("metric").onchange = () => chart(runs, el("metric").value);
    await chart(runs, el("metric").value);
  } catch (err) {
    if (seq === comparisonVersion) el("message").textContent = `Could not load comparison: ${err.message}`;
  }
}

function svgNode(tag, attrs, text) {
  const item = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, val] of Object.entries(attrs)) item.setAttribute(key, val);
  if (text !== undefined) item.textContent = text;
  return item;
}

async function chart(runs, metric) {
  const seq = ++chartVersion;
  el("chart").replaceChildren();
  el("chart-note").textContent = "Loading metric…";
  try {
    const results = await Promise.all(runs.map((run) => api(
      `/api/runs/${run.id}/series?${new URLSearchParams({ metric })}`
    )));
    if (seq !== chartVersion) return;
    const all = results.flatMap((s) => s.points);
    if (!all.length) {
      el("chart-note").textContent = "No points for this metric.";
      return;
    }
    const xs = all.map(([step]) => step), ys = all.map(([, value]) => value);
    const xmin = Math.min(...xs), xmax = Math.max(...xs);
    const ymin = Math.min(...ys), ymax = Math.max(...ys);
    const scale = Math.max(Math.abs(ymin), Math.abs(ymax)) || 1;
    const unit = (v, lo, hi) => hi === lo ? 0.5 : (v - lo) / (hi - lo);
    const x = (s) => 110 + 680 * unit(s, xmin, xmax);
    const y = (v) => 230 - 210 * unit(v / scale, ymin / scale, ymax / scale);
    const fig = svgNode("svg", { viewBox: "0 0 820 280", role: "img", "aria-label": `${metric} by step` });
    const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
    for (const f of [0, .25, .5, .75, 1]) {
      const py = 230 - f * 210, px = 110 + f * 680;
      fig.append(svgNode("line", { x1: 110, x2: 790, y1: py, y2: py, stroke: "#dbe2ec" }),
        svgNode("text", { x: 101, y: py + 4, "text-anchor": "end" }, format.format(ymin * (1 - f) + ymax * f)),
        svgNode("text", { x: px, y: 250, "text-anchor": "middle" }, format.format(xmin + f * (xmax - xmin))));
    }
    fig.append(svgNode("text", { x: 450, y: 272, "text-anchor": "middle" }, "Step"));
    const legend = node("ul");
    results.forEach(({ points }, i) => {
      if (!points.length) {
        legend.append(node("li", `${runs[i].name}: no data`));
        return;
      }
      const color = colors[i];
      if (points.length === 1) {
        fig.append(svgNode("circle", { cx: x(points[0][0]), cy: y(points[0][1]), r: 4, fill: color }));
      } else {
        fig.append(svgNode("polyline", {
          points: points.map(([s, v]) => `${x(s)},${y(v)}`).join(" "),
          fill: "none", stroke: color, "stroke-width": 2,
          "stroke-dasharray": ["none", "7 3", "2 3", "9 3 2 3"][i],
        }));
      }
      const [step, value] = points[points.length - 1];
      const item = node("li", `${runs[i].name}: ${format.format(value)} at step ${step}`);
      item.style.color = color;
      legend.append(item);
    });
    el("chart").append(fig, legend);
    el("chart-note").textContent = results.some((s) => s.truncated)
      ? "Showing the latest 2,000 steps per series; earlier points are retained in SQLite." : "";
  } catch (err) {
    if (seq === chartVersion) el("chart-note").textContent = `Could not load metric: ${err.message}`;
  }
}

el("filters").onsubmit = (event) => {
  event.preventDefault();
  project = el("project").value.trim();
  offset = 0;
  listRuns();
};
el("refresh").onclick = () => { listRuns(); listDatasets(); compare(); };
el("prev").onclick = () => { offset = Math.max(0, offset - 100); listRuns(); };
el("next").onclick = () => { if (nextOffset !== null) { offset = nextOffset; listRuns(); } };
listRuns();
listDatasets();
compare().then(() => { if (linked.length) el("compare-title").scrollIntoView(); });
