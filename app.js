"use strict";

// ---- Helpers ---------------------------------------------------------------------------------

const el = (id) => document.getElementById(id);
const node = (tag, text, className) => {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null) n.textContent = text;
  if (className) n.className = className;
  return n;
};
const svgNode = (tag, attrs = {}, text) => {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, val] of Object.entries(attrs)) n.setAttribute(key, val);
  if (text !== undefined) n.textContent = text;
  return n;
};

async function api(path) {
  const response = await fetch(path);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || response.statusText);
  return body;
}

const MAX_COMPARE = 4;
const runColor = (i) => `var(--run-${i + 1})`;
const runIdPattern = /^[a-f0-9]{32}$/;
const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
const fmt = (v) => (typeof v === "number" ? number.format(v) : String(v));

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

function duration(run) {
  const end = run.finished_at ? new Date(run.finished_at) : run.status === "running" ? new Date() : null;
  if (!end) return "—";
  let s = Math.max(0, Math.round((end - new Date(run.created_at)) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  s %= 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function bytes(n) {
  if (n === null || n === undefined) return "—";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = n > 0 ? Math.min(units.length - 1, Math.floor(Math.log10(n) / 3)) : 0;
  return `${(n / 1000 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[i]}`;
}

function statusPill(status) {
  const pill = node("span", null, `status ${status}`);
  pill.append(node("span", null, `dot ${status}`), status);
  return pill;
}

function closeIcon() {
  const svg = svgNode("svg", { viewBox: "0 0 12 12", width: 10, height: 10, "aria-hidden": "true" });
  svg.append(svgNode("path", { d: "M2 2l8 8M10 2l-8 8", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round" }));
  return svg;
}

// Nested config flattened to dotted keys, so runs compare row by row.
function flatten(value, prefix = "", out = {}) {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (Array.isArray(value) && value.some((v) => v && typeof v === "object")) {
    value.forEach((v, i) => flatten(v, `${prefix}.${i}`, out));
  } else if (prefix) {
    out[prefix] = typeof value === "string" ? value : JSON.stringify(value);
  }
  return out;
}

// ---- State -----------------------------------------------------------------------------------

const query = new URLSearchParams(location.search);
const state = {
  view: query.get("view") === "datasets" ? "datasets" : "runs",
  open: (query.get("run") || "").split(",").filter((id) => runIdPattern.test(id)).slice(0, MAX_COMPARE),
  tab: query.get("tab") || "",
  project: query.get("project") || "",
  search: "",
  runs: [],
  nextOffset: null,
  details: [],
};
const series = new Map(); // "runId metric" -> Promise of {points, truncated}
let workspaceVersion = 0, listVersion = 0;

function syncAddress(push = false) {
  const url = new URL(location.href);
  url.search = "";
  if (state.view === "datasets") url.searchParams.set("view", "datasets");
  else {
    if (state.project) url.searchParams.set("project", state.project);
    if (state.open.length) url.searchParams.set("run", state.open.join(","));
    if (state.open.length && state.tab) url.searchParams.set("tab", state.tab);
  }
  history[push ? "pushState" : "replaceState"](null, "", url);
}

function getSeries(runId, metric) {
  const key = `${runId} ${metric}`;
  if (!series.has(key)) {
    const promise = api(`/api/runs/${runId}/series?${new URLSearchParams({ metric })}`);
    promise.catch(() => series.delete(key));
    series.set(key, promise);
  }
  return series.get(key);
}

// ---- Views -----------------------------------------------------------------------------------

function showView() {
  const datasets = state.view === "datasets";
  el("runs-view").hidden = datasets;
  el("datasets-view").hidden = !datasets;
  el(datasets ? "view-datasets" : "view-runs").setAttribute("aria-current", "page");
  el(datasets ? "view-runs" : "view-datasets").removeAttribute("aria-current");
  document.title = datasets ? "Datasets · Runtrack" : "Runtrack";
  if (datasets) loadDatasets();
}

for (const [id, view] of [["view-runs", "runs"], ["view-datasets", "datasets"]]) {
  el(id).addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    if (state.view === view) return;
    state.view = view;
    syncAddress(true);
    showView();
  });
}
window.addEventListener("popstate", () => {
  const q = new URLSearchParams(location.search);
  state.view = q.get("view") === "datasets" ? "datasets" : "runs";
  state.open = (q.get("run") || "").split(",").filter((id) => runIdPattern.test(id)).slice(0, MAX_COMPARE);
  state.tab = q.get("tab") || "";
  showView();
  renderList();
  renderWorkspace();
});

// ---- Run list --------------------------------------------------------------------------------

async function loadProjects() {
  try {
    const { projects } = await api("/api/projects");
    const select = el("project");
    select.replaceChildren(new Option("All projects", ""),
      ...projects.map((p) => new Option(`${p.name} (${p.runs})`, p.name)));
    if (state.project && !projects.some((p) => p.name === state.project)) {
      select.append(new Option(state.project, state.project));
    }
    select.value = state.project;
  } catch {
    // The picker keeps "All projects"; the list itself reports load errors.
  }
}

async function loadRuns(append = false) {
  const seq = ++listVersion;
  const offset = append ? state.nextOffset : 0;
  el("more").disabled = true;
  try {
    const data = await api(`/api/runs?${new URLSearchParams({ project: state.project, offset })}`);
    if (seq !== listVersion) return;
    state.runs = append ? state.runs.concat(data.runs) : data.runs;
    state.nextOffset = data.next_offset;
    renderList();
  } catch (err) {
    if (seq !== listVersion) return;
    el("runs").replaceChildren(node("li", `Could not load runs: ${err.message}`, "list-note"));
  } finally {
    el("more").disabled = false;
  }
}

function renderList() {
  const term = state.search.toLowerCase();
  const shown = state.runs.filter((r) => !term || `${r.name} ${r.project} ${r.model}`.toLowerCase().includes(term));
  const rows = shown.map((run) => {
    const li = node("li", null, "run-row");
    const index = state.open.indexOf(run.id);
    li.setAttribute("aria-current", String(state.open.length === 1 && index === 0));
    const box = node("input");
    box.type = "checkbox";
    box.checked = index >= 0;
    box.disabled = index < 0 && state.open.length >= MAX_COMPARE;
    box.title = box.disabled ? `Compare up to ${MAX_COMPARE} runs` : "Compare";
    box.setAttribute("aria-label", `Compare ${run.name}`);
    box.addEventListener("change", () => toggleCompare(run.id));
    const main = node("button", null, "run-main");
    main.type = "button";
    const name = node("span", null, "run-name");
    name.append(node("span", null, `dot ${run.status}`), node("span", run.name));
    if (index >= 0 && state.open.length > 1) {
      const swatch = node("span", null, "swatch");
      swatch.style.background = runColor(index);
      name.append(swatch);
    }
    const age = node("span", ago(run.created_at), "run-age");
    age.title = when(run.created_at);
    main.append(name, age, node("span", [run.project, run.model].filter(Boolean).join(" · "), "run-meta"));
    main.addEventListener("click", () => openRun(run.id));
    li.append(box, main);
    return li;
  });
  if (!rows.length) {
    rows.push(node("li", state.runs.length ? "No loaded run matches." : "No runs yet.", "list-note"));
  }
  el("runs").replaceChildren(...rows);
  el("more").hidden = state.nextOffset === null;
}

function openRun(id) {
  state.open = [id];
  if (!["overview", "charts", "media", "logs", "config"].includes(state.tab)) state.tab = "";
  syncAddress();
  renderList();
  renderWorkspace();
  el("workspace").scrollTop = 0;
  if (matchMedia("(max-width: 820px)").matches) window.scrollTo(0, 0);
}

function toggleCompare(id) {
  const i = state.open.indexOf(id);
  if (i >= 0) state.open.splice(i, 1);
  else if (state.open.length < MAX_COMPARE) state.open.push(id);
  syncAddress();
  renderList();
  renderWorkspace();
}

el("project").addEventListener("change", () => {
  state.project = el("project").value;
  syncAddress();
  loadRuns();
});
el("search").addEventListener("input", () => {
  state.search = el("search").value;
  renderList();
});
el("more").addEventListener("click", () => loadRuns(true));
el("back").addEventListener("click", () => {
  state.open = [];
  syncAddress();
  renderList();
  renderWorkspace();
});

// ---- Workspace -------------------------------------------------------------------------------

async function renderWorkspace() {
  const seq = ++workspaceVersion;
  const shell = el("runs-view");
  shell.classList.toggle("has-open", state.open.length > 0);
  el("empty").hidden = state.open.length > 0;
  el("open").hidden = !state.open.length;
  if (!state.open.length) {
    state.details = [];
    return;
  }
  try {
    const runs = await Promise.all(state.open.map((id) => api(`/api/runs/${id}`)));
    if (seq !== workspaceVersion) return;
    state.details = runs;
    document.title = runs.length === 1 ? `${runs[0].name} · Runtrack` : `Comparing ${runs.length} runs · Runtrack`;
    el("head").replaceChildren(runs.length === 1 ? singleHead(runs[0]) : compareHead(runs));
    renderTabs(runs);
  } catch (err) {
    if (seq !== workspaceVersion) return;
    el("head").replaceChildren(node("p", `Could not load the run: ${err.message}`, "note"));
    el("tabs").replaceChildren();
    el("panel").replaceChildren();
  }
}

function singleHead(run) {
  const head = node("div", null, "run-head");
  const title = node("div", null, "run-title");
  title.append(statusPill(run.status), node("h1", run.name));
  const facts = node("p", null, "facts");
  const fact = (label, value, tip) => {
    const span = node("span", `${label} `);
    const b = node("b", value);
    if (tip) b.title = tip;
    span.append(b);
    facts.append(span);
  };
  fact("Project", run.project);
  if (run.model) fact("Model", [run.model, run.revision].filter(Boolean).join(" @ "));
  fact("Started", ago(run.created_at), when(run.created_at));
  fact(run.status === "running" ? "Running for" : "Took", duration(run));
  head.append(title, facts);
  const actions = node("div", null, "actions");
  for (const [label, url] of Object.entries(run.links || {})) {
    if (!/^https?:\/\//.test(url)) continue; // the server allows only http(s); check before linking
    const a = node("a", label, "chip");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    actions.append(a);
  }
  if (run.log_uri) {
    const raw = node("a", "Raw log", "chip");
    raw.href = `/api/runs/${run.id}/output?tail=1048576`;
    raw.target = "_blank";
    raw.rel = "noopener";
    actions.append(raw);
  }
  const copy = node("button", "Copy link", "chip");
  copy.type = "button";
  copy.addEventListener("click", async () => {
    const url = new URL(location.origin);
    url.searchParams.set("run", run.id);
    try {
      await navigator.clipboard.writeText(url.href);
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Copy failed";
    }
    setTimeout(() => { copy.textContent = "Copy link"; }, 1500);
  });
  actions.append(copy);
  head.append(actions);
  return head;
}

function compareHead(runs) {
  const head = node("div", null, "run-head");
  head.append(node("h1", `Comparing ${runs.length} runs`));
  const list = node("div", null, "compare-runs");
  runs.forEach((run, i) => {
    const chip = node("span", null, "chip");
    const swatch = node("span", null, "swatch");
    swatch.style.background = runColor(i);
    const open = node("a", run.name);
    open.href = `/?run=${run.id}`;
    open.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      openRun(run.id);
    });
    const remove = node("button");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${run.name} from comparison`);
    remove.append(closeIcon());
    remove.addEventListener("click", () => toggleCompare(run.id));
    chip.append(swatch, node("span", null, `dot ${run.status}`), open, remove);
    list.append(chip);
  });
  head.append(list);
  return head;
}

function renderTabs(runs) {
  const single = runs.length === 1;
  const metrics = [...new Set(runs.flatMap((r) => r.metrics))].sort();
  const images = runs.reduce((n, r) => n + Object.keys(r.images || {}).length, 0);
  const tabs = single
    ? [["overview", "Overview"], ["charts", "Charts", metrics.length], ["media", "Media", images],
      ["logs", "Logs", null, !runs[0].log_uri], ["config", "Config", Object.keys(flatten(runs[0].config)).length]]
    : [["charts", "Charts", metrics.length], ["summary", "Summary"], ["media", "Media", images]];
  const available = tabs.filter(([, , count, hidden]) => !hidden && count !== 0);
  if (!available.some(([id]) => id === state.tab)) state.tab = available[0][0];
  syncAddress();
  el("tabs").replaceChildren(...available.map(([id, label, count]) => {
    const button = node("button", label);
    button.type = "button";
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(id === state.tab));
    if (count) button.append(node("span", String(count), "count"));
    button.addEventListener("click", () => {
      state.tab = id;
      renderTabs(runs);
    });
    return button;
  }));
  el("tabs").setAttribute("role", "tablist");
  const panel = el("panel");
  const render = {
    overview: () => overview(runs[0], metrics),
    charts: () => charts(runs, metrics),
    media: () => media(runs),
    logs: () => logView(runs[0]),
    config: () => configTable(runs[0]),
    summary: () => summary(runs, metrics),
  }[state.tab];
  panel.replaceChildren(render());
}

// ---- Overview --------------------------------------------------------------------------------

function overview(run, metrics) {
  const wrap = node("div", null, "overview");
  if (run.error) {
    const failure = node("section", null, "card failure");
    failure.append(node("h2", "Why it failed"), node("pre", run.error));
    wrap.append(failure);
  }
  const about = node("section", null, "card");
  const kv = node("dl", null, "kv");
  const row = (label, value, mono = false) => {
    const dd = node("dd");
    if (value instanceof Node) dd.append(value);
    else dd.textContent = value;
    if (mono) dd.className = "mono";
    kv.append(node("dt", label), dd);
  };
  row("Status", statusPill(run.status));
  row("Started", when(run.created_at));
  if (run.finished_at) row("Finished", when(run.finished_at));
  row("Duration", duration(run));
  row("Model", run.model || "Not recorded");
  if (run.revision) row("Revision", run.revision, true);
  if (run.datasets.length) {
    const list = node("span", null, "ds-runs");
    for (const name of run.datasets) {
      const a = node("a", name, "chip");
      a.href = `/?view=datasets#${encodeURIComponent(name)}`;
      list.append(a);
    }
    row("Datasets", list);
  }
  const tokens = Object.entries(run.tokens).filter(([, v]) => v !== "0");
  if (tokens.length) row("Tokens", tokens.map(([k, v]) => `${BigInt(v).toLocaleString()} ${k}`).join(" · "));
  row("Run id", run.id, true);
  about.append(node("h2", "Run"), kv);
  wrap.append(about);

  const summaryCard = node("section", null, "card");
  summaryCard.append(node("h2", "Latest values"));
  if (!metrics.length) {
    summaryCard.append(node("p", "No metrics logged.", "note"));
  } else {
    const table = node("table", null, "grid");
    const body = node("tbody");
    table.append(body);
    for (const metric of metrics) {
      const tr = node("tr");
      const value = node("td", "…", "num");
      const step = node("td", "", "num note");
      tr.append(node("td", metric), value, step);
      body.append(tr);
      getSeries(run.id, metric).then(({ points }) => {
        const last = points[points.length - 1];
        value.textContent = last ? fmt(last[1]) : "—";
        step.textContent = last ? `step ${last[0].toLocaleString()}` : "";
      }, () => { value.textContent = "error"; });
    }
    summaryCard.append(table);
  }
  wrap.append(summaryCard);
  return wrap;
}

// ---- Charts ----------------------------------------------------------------------------------

const W = 420, H = 200, L = 58, R = 10, T = 10, B = 26;
const tick = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 });
let panels = [];

// Hovering one panel marks the same step on every panel and reads out each run's value there.
function hover(step) {
  for (const p of panels) p.mark(step);
}

function charts(runs, metrics) {
  panels = [];
  const grid = node("div", null, "charts");
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      entry.target.load();
    }
  }, { rootMargin: "300px" });
  for (const metric of metrics) {
    const card = node("section", null, "card chart");
    const head = node("div", null, "chart-head");
    const readout = node("span", "", "readout");
    head.append(node("h2", metric), readout);
    const figure = node("div");
    figure.style.aspectRatio = `${W} / ${H}`;
    const legend = node("ul", null, "legend");
    card.append(head, figure, legend);
    card.load = () => drawChart(runs, metric, figure, legend, readout);
    observer.observe(card);
    grid.append(card);
  }
  return grid;
}

async function drawChart(runs, metric, figure, legend, readout) {
  let results;
  try {
    results = await Promise.all(runs.map((run) => (run.metrics.includes(metric)
      ? getSeries(run.id, metric) : Promise.resolve({ points: [], truncated: false }))));
  } catch (err) {
    figure.replaceChildren(node("p", `Could not load: ${err.message}`, "note"));
    return;
  }
  const all = results.flatMap((s) => s.points);
  if (!all.length) {
    figure.replaceChildren(node("p", "No points.", "note"));
    return;
  }
  const xs = all.map(([s]) => s), ys = all.map(([, v]) => v);
  const xmin = Math.min(...xs), xmax = Math.max(...xs);
  let ymin = Math.min(...ys), ymax = Math.max(...ys);
  if (ymin === ymax) { ymin -= Math.abs(ymin) * 0.1 || 1; ymax += Math.abs(ymax) * 0.1 || 1; }
  const x = (s) => L + (W - L - R) * (xmax === xmin ? 0.5 : (s - xmin) / (xmax - xmin));
  const y = (v) => T + (H - T - B) * (1 - (v - ymin) / (ymax - ymin));
  const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${metric} by step` });
  for (const f of [0, 1 / 3, 2 / 3, 1]) {
    const v = ymin + f * (ymax - ymin);
    svg.append(svgNode("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: "#e6e9ed" }),
      svgNode("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }, tick.format(v)));
  }
  svg.append(svgNode("text", { x: L, y: H - 6, "text-anchor": "start" }, fmt(xmin)),
    svgNode("text", { x: W - R, y: H - 6, "text-anchor": "end" }, fmt(xmax)),
    svgNode("text", { x: (L + W - R) / 2, y: H - 6, "text-anchor": "middle" }, "step"));
  results.forEach(({ points }, i) => {
    if (!points.length) return;
    const color = runColor(i);
    if (points.length === 1) {
      svg.append(svgNode("circle", { cx: x(points[0][0]), cy: y(points[0][1]), r: 3.5, fill: color }));
    } else {
      svg.append(svgNode("polyline", {
        points: points.map(([s, v]) => `${x(s).toFixed(1)},${y(v).toFixed(1)}`).join(" "),
        fill: "none", stroke: color, "stroke-width": 1.75, "stroke-linejoin": "round",
        "vector-effect": "non-scaling-stroke",
      }));
    }
  });
  const cross = svgNode("line", { y1: T, y2: H - B, class: "cross", visibility: "hidden" });
  const dots = results.map((_, i) => svgNode("circle", { r: 3.5, fill: runColor(i), stroke: "#fff", "stroke-width": 1.5, visibility: "hidden" }));
  svg.append(cross, ...dots);
  figure.replaceChildren(svg);

  const single = runs.length === 1;
  const valueAt = (points, step) => {
    let best = null;
    for (const p of points) if (p[0] <= step) best = p; else break;
    return best || points[0];
  };
  const label = (step) => {
    const items = results.map(({ points }, i) => {
      if (!points.length) return null;
      const p = step === null ? points[points.length - 1] : valueAt(points, step);
      return [i, p];
    });
    if (single) {
      const p = items[0] && items[0][1];
      readout.textContent = p ? `${fmt(p[1])} at step ${p[0].toLocaleString()}` : "";
      legend.replaceChildren();
    } else {
      readout.textContent = step === null ? "latest" : `step ${step.toLocaleString()}`;
      legend.replaceChildren(...items.filter(Boolean).map(([i, p]) => {
        const li = node("li");
        const swatch = node("span", null, "swatch");
        swatch.style.background = runColor(i);
        li.append(swatch, `${runs[i].name} `, node("b", fmt(p[1])));
        return li;
      }));
    }
    return items;
  };
  label(null);
  if (results.some((s) => s.truncated)) legend.append(node("li", "latest 2,000 points shown"));

  const panel = {
    mark(step) {
      if (step === null) {
        cross.setAttribute("visibility", "hidden");
        dots.forEach((d) => d.setAttribute("visibility", "hidden"));
        label(null);
        return;
      }
      const s = Math.min(xmax, Math.max(xmin, step));
      cross.setAttribute("x1", x(s));
      cross.setAttribute("x2", x(s));
      cross.setAttribute("visibility", "visible");
      label(s).forEach((item, i) => {
        if (!item) return dots[i].setAttribute("visibility", "hidden");
        dots[i].setAttribute("cx", x(item[1][0]));
        dots[i].setAttribute("cy", y(item[1][1]));
        dots[i].setAttribute("visibility", "visible");
      });
    },
  };
  panels.push(panel);
  svg.addEventListener("pointermove", (event) => {
    const box = svg.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * W;
    const f = Math.min(1, Math.max(0, (px - L) / (W - L - R)));
    hover(Math.round(xmin + f * (xmax - xmin)));
  });
  svg.addEventListener("pointerleave", () => hover(null));
}

// ---- Media -----------------------------------------------------------------------------------

function gallery(run) {
  const grid = node("div", null, "gallery");
  for (const label of Object.keys(run.images || {})) {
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
  return grid;
}

function media(runs) {
  if (runs.length === 1) return gallery(runs[0]);
  const wrap = node("div");
  runs.forEach((run, i) => {
    if (!Object.keys(run.images || {}).length) return;
    const section = node("section", null, "media-run");
    const title = node("h2");
    const swatch = node("span", null, "swatch");
    swatch.style.background = runColor(i);
    title.append(swatch, run.name);
    section.append(title, gallery(run));
    wrap.append(section);
  });
  return wrap;
}

// ---- Logs ------------------------------------------------------------------------------------

// Terminal output as a person would see it: a carriage return redraws the line (progress bars).
function screen(text) {
  return text.split("\n").map((line) => line.slice(line.lastIndexOf("\r", line.length - 2) + 1)).join("\n");
}

// The run's output: the last 64 KiB, then, while the run is running and the log is on screen,
// whatever was appended, every 2 s. Only the last 256 KiB is kept.
function logView(run) {
  const wrap = node("div");
  const tools = node("div", null, "log-tools");
  const status = node("span", run.status === "running" ? "Following live output" : "Last 64 KiB of the log");
  const followLabel = node("label");
  const follow = node("input");
  follow.type = "checkbox";
  follow.checked = true;
  followLabel.append(follow, " Stick to the end");
  tools.append(status, followLabel);
  const pre = node("pre", "Loading…", "log");
  pre.tabIndex = 0;
  wrap.append(tools, pre);
  let text = "", offset = null;
  const decoder = new TextDecoder(); // streaming, so a character split across chunks survives
  (async () => {
    await new Promise((done) => setTimeout(done, 0));
    while (pre.isConnected) {
      const q = offset === null ? "tail=65536" : `offset=${offset}`;
      let response;
      try {
        response = await fetch(`/api/runs/${run.id}/output?${q}`);
      } catch (err) {
        pre.textContent = `Could not load the log: ${err.message}`;
        return;
      }
      if (!response.ok) {
        pre.textContent = (await response.json()).error || response.statusText;
        return;
      }
      offset = Number(response.headers.get("X-Log-Offset"));
      const chunk = await response.arrayBuffer();
      const textChunk = decoder.decode(chunk, { stream: true });
      if (textChunk || text === "") {
        text = (text + textChunk).slice(-262144);
        pre.textContent = screen(text) || "The log is empty.";
        if (follow.checked) pre.scrollTop = pre.scrollHeight;
      }
      if (run.status !== "running" && !chunk.byteLength) return;
      await new Promise((done) => setTimeout(done, chunk.byteLength >= 1048576 ? 0 : 2000));
    }
  })();
  return wrap;
}

// ---- Config and summary ----------------------------------------------------------------------

function configTable(run) {
  const rows = Object.entries(flatten(run.config));
  const wrap = node("div");
  const toolbar = node("div", null, "toolbar");
  const label = node("label", null, "sr");
  label.textContent = "Filter config";
  const filter = node("input");
  filter.type = "search";
  filter.placeholder = "Filter keys or values";
  filter.className = "filter";
  label.htmlFor = filter.id = "config-filter";
  toolbar.append(label, filter);
  const table = node("table", null, "grid");
  const thead = node("thead");
  const hr = node("tr");
  hr.append(node("th", "Key"), node("th", "Value"));
  thead.append(hr);
  const body = node("tbody");
  table.append(thead, body);
  const draw = () => {
    const term = filter.value.toLowerCase();
    body.replaceChildren(...rows.filter(([k, v]) => !term || `${k} ${v}`.toLowerCase().includes(term)).map(([k, v]) => {
      const tr = node("tr");
      tr.append(node("td", k, "mono"), node("td", v, "mono"));
      return tr;
    }));
  };
  filter.addEventListener("input", draw);
  draw();
  const scroll = node("div", null, "table-wrap");
  scroll.append(table);
  wrap.append(toolbar, scroll);
  return wrap;
}

function summary(runs, metrics) {
  const wrap = node("div");
  const toolbar = node("div", null, "toolbar");
  const onlyLabel = node("label");
  const only = node("input");
  only.type = "checkbox";
  only.checked = true;
  onlyLabel.append(only, "Only config that differs");
  toolbar.append(onlyLabel);
  const table = node("table", null, "grid");
  const thead = node("thead");
  const hr = node("tr");
  hr.append(node("th", ""));
  runs.forEach((run, i) => {
    const th = node("th");
    th.scope = "col";
    const swatch = node("span", null, "swatch");
    swatch.style.background = runColor(i);
    th.append(swatch, ` ${run.name}`);
    hr.append(th);
  });
  thead.append(hr);
  const body = node("tbody");
  table.append(thead, body);
  const section = (title) => {
    const tr = node("tr");
    const th = node("th", title);
    th.colSpan = runs.length + 1;
    th.scope = "colgroup";
    tr.append(th);
    tr.className = "group";
    body.append(tr);
  };
  const row = (label, values, mono = false) => {
    const tr = node("tr");
    tr.append(node("th", label));
    tr.firstChild.scope = "row";
    for (const v of values) {
      const td = node("td");
      if (v instanceof Node) td.append(v);
      else td.textContent = v;
      if (mono) td.className = "mono";
      tr.append(td);
    }
    const plain = values.map((v) => (v instanceof Node ? v.textContent : v));
    if (new Set(plain).size > 1) tr.classList.add("differs");
    body.append(tr);
    return tr;
  };
  section("Run");
  row("Status", runs.map((r) => statusPill(r.status)));
  row("Project", runs.map((r) => r.project));
  row("Model", runs.map((r) => r.model || "—"));
  row("Started", runs.map((r) => when(r.created_at)));
  row("Duration", runs.map((r) => duration(r)));
  if (metrics.length) {
    section("Latest metric values");
    for (const metric of metrics) {
      const cells = runs.map(() => node("span", "…"));
      const tr = row(metric, cells);
      tr.classList.remove("differs");
      runs.forEach((run, i) => {
        if (!run.metrics.includes(metric)) { cells[i].textContent = "—"; return; }
        getSeries(run.id, metric).then(({ points }) => {
          const last = points[points.length - 1];
          cells[i].textContent = last ? fmt(last[1]) : "—";
        }, () => { cells[i].textContent = "error"; });
      });
    }
  }
  const configs = runs.map((r) => flatten(r.config));
  const keys = [...new Set(configs.flatMap((c) => Object.keys(c)))].sort();
  section("Config");
  const configRows = keys.map((key) => row(key, configs.map((c) => (key in c ? c[key] : "—")), true));
  const applyFilter = () => {
    for (const tr of configRows) tr.hidden = only.checked && !tr.classList.contains("differs");
  };
  only.addEventListener("change", applyFilter);
  applyFilter();
  const scroll = node("div", null, "table-wrap");
  scroll.append(table);
  wrap.append(toolbar, scroll);
  return wrap;
}

// ---- Datasets --------------------------------------------------------------------------------

let datasets = null;

async function loadDatasets(force = false) {
  if (datasets && !force) return renderDatasets();
  try {
    datasets = (await api("/api/datasets")).datasets;
    renderDatasets();
  } catch (err) {
    const row = node("tr"), cell = node("td", `Could not load datasets: ${err.message}`);
    cell.colSpan = 6;
    row.append(cell);
    el("datasets").replaceChildren(row);
  }
}

function renderDatasets() {
  const term = el("dataset-search").value.toLowerCase();
  const target = decodeURIComponent(location.hash.slice(1));
  const rows = [];
  for (const d of datasets) {
    if (term && !`${d.name} ${d.uri} ${d.license} ${d.description}`.toLowerCase().includes(term)) continue;
    const tr = node("tr");
    tr.id = `dataset-${d.name}`;
    const nameCell = node("td");
    const toggle = node("button", d.name, "ds-name");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    nameCell.append(toggle);
    tr.append(nameCell, node("td", d.uri, "mono"), node("td", bytes(d.size_bytes), "num"),
      node("td", d.files === null ? "—" : d.files.toLocaleString(), "num"), node("td", d.license || "—"),
      node("td", String(d.runs), "num"));
    const detail = node("tr", null, "ds-detail");
    detail.hidden = true;
    const cell = node("td");
    cell.colSpan = 6;
    detail.append(cell);
    const expand = async () => {
      const open = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(open));
      detail.hidden = !open;
      if (!open || cell.childNodes.length) return;
      cell.append(node("p", d.description || "No description."));
      const runsLine = node("div", null, "ds-runs");
      cell.append(runsLine);
      if (Object.keys(d.metadata).length) cell.append(node("pre", JSON.stringify(d.metadata, null, 2)));
      if (d.runs) {
        try {
          const info = await api(`/api/datasets/${encodeURIComponent(d.name)}`);
          for (const r of info.runs) {
            const a = node("a", null, "chip");
            a.href = `/?run=${r.id}`;
            a.append(node("span", null, `dot ${r.status}`), `${r.project} / ${r.name}`);
            runsLine.append(a);
          }
        } catch (err) {
          runsLine.append(node("span", `Could not load runs: ${err.message}`, "note"));
        }
      } else {
        runsLine.append(node("span", "No runs have used it yet.", "note"));
      }
    };
    toggle.addEventListener("click", expand);
    rows.push(tr, detail);
    if (target === d.name) setTimeout(() => { expand(); tr.scrollIntoView({ block: "center" }); }, 0);
  }
  if (!rows.length) {
    const row = node("tr"), cell = node("td", datasets.length ? "No dataset matches." : "No datasets registered.");
    cell.colSpan = 6;
    row.append(cell);
    rows.push(row);
  }
  el("datasets").replaceChildren(...rows);
}

el("dataset-search").addEventListener("input", () => datasets && renderDatasets());

// ---- Start -----------------------------------------------------------------------------------

el("refresh").addEventListener("click", () => {
  series.clear();
  loadProjects();
  loadRuns();
  if (state.view === "datasets") loadDatasets(true);
  else renderWorkspace();
});

// Keep the list fresh while the page is visible: new runs appear on top and statuses update,
// without dropping older pages already loaded.
setInterval(async () => {
  if (document.hidden || state.view !== "runs") return;
  try {
    const data = await api(`/api/runs?${new URLSearchParams({ project: state.project, offset: 0 })}`);
    const fresh = new Map(data.runs.map((r) => [r.id, r]));
    const known = new Set(state.runs.map((r) => r.id));
    state.runs = data.runs.filter((r) => !known.has(r.id))
      .concat(state.runs.map((r) => fresh.get(r.id) || r));
    renderList();
  } catch {
    // Leave the list as it is; the next tick or Refresh tries again.
  }
}, 30000);

el("project").value = state.project;
showView();
loadProjects();
loadRuns();
renderWorkspace();
