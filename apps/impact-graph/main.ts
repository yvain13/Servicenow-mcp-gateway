import cytoscape from "cytoscape";
import type { Core, ElementDefinition, Layouts, NodeSingular } from "cytoscape";
import fcose from "cytoscape-fcose";
import { createShell, el, banner, loading, errorMessage } from "../_shared/shell";
import type { Shell } from "../_shared/shell";
import type { GraphNode, ImpactGraph } from "../../src/handlers/impact/types";
import { headerText, legendItems, revealWaves, toElements } from "./model";
import type { ElementDef } from "./model";
import { readPalette, stylesheet } from "./styles";
import "./style.css";

cytoscape.use(fcose);

const WAVE_MS = 400;
const FADE_MS = 300;
const PULSE_MS = 1200;
const TYPE_NAMES: Record<string, string> = {
  incident: "Incident",
  change: "Change",
  problem: "Problem",
  ci: "Configuration item",
  service: "Service",
};
const IMPACT_NAMES: Record<string, string> = { impacted: "Impacted", exposed: "Exposed", at_risk: "At risk" };

const root = document.getElementById("root")!;
const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
let shell: Shell | undefined;
let cy: Core | undefined;
let layout: Layouts | undefined;
let timers: number[] = [];
let nodes = new Map<string, GraphNode>();
const details = new Map<string, { fields: Record<string, string>; url?: string }>();
const hiddenLayers = new Set<number>();
let selectedId: string | null = null;

// ── rendering ────────────────────────────────────────────────────────────────

function render(g: ImpactGraph): void {
  teardown();
  nodes = new Map(g.nodes.map((n) => [n.id, n]));
  details.clear();
  hiddenLayers.clear();
  selectedId = null;

  const canvas = el("div", { class: "ig-canvas", "aria-label": "Impact graph" });
  const panel = el("aside", { class: "ig-panel", "aria-live": "polite" });
  const fit = el("button", { type: "button", class: "ig-fit", title: "Fit graph to view" }, "Fit");
  fit.onclick = () => cy?.animate({ fit: { eles: cy.elements(":visible"), padding: 30 } }, { duration: reduced ? 0 : 400 });
  const stage = el("div", { class: "ig-stage" }, canvas, fit, panel);
  const legend = el("div", { class: "ig-legend", role: "group", "aria-label": "Layers" });

  root.replaceChildren(renderHeader(g), legend, stage, renderKey());
  renderLegend(g, legend);

  cy = cytoscape({
    container: canvas,
    style: stylesheet(readPalette()),
    minZoom: 0.25,
    maxZoom: 1.5, // small graphs stay readable instead of fitting to giant nodes
    boxSelectionEnabled: false,
  });
  wireInteraction(cy, panel);
  reveal(g, cy);
}

function renderHeader(g: ImpactGraph): HTMLElement {
  const text = headerText(g);
  const colon = text.indexOf(": ");
  const head = colon > 0 ? text.slice(0, colon) : text;
  const parts = colon > 0 ? text.slice(colon + 2).split(" · ") : [];
  const h = el("h1", { class: "ig-head", title: text }, el("span", { class: "ig-root mono" }, head));
  parts.forEach((p, i) => h.append(el("span", { class: `ig-stat${/(^|\s)0(\s|$)/.test(p) ? " zero" : ""}`, style: `--i:${i}` }, p)));
  return h;
}

function renderLegend(g: ImpactGraph, box: HTMLElement): void {
  for (const item of legendItems(g)) {
    const toggleable = item.status === "ok";
    const label = [
      el("span", { class: "ig-layer-n" }, String(item.layer)),
      el("span", { class: "ig-layer-name" }, item.name),
      ...(item.count ? [el("span", { class: "ig-layer-count" }, String(item.count))] : []),
      ...(item.note ? [el("span", { class: "ig-layer-note" }, item.note)] : []),
    ];
    if (!toggleable) {
      box.append(el("span", { class: `ig-layer ${item.status}`, title: item.note ?? item.name }, ...label));
      continue;
    }
    const b = el("button", { type: "button", class: "ig-layer", "aria-pressed": "true", title: `Show or hide ${item.name}` }, ...label);
    b.onclick = () => {
      const off = !hiddenLayers.has(item.layer);
      if (off) hiddenLayers.add(item.layer);
      else hiddenLayers.delete(item.layer);
      b.setAttribute("aria-pressed", String(!off));
      cy?.nodes().filter((n) => n.data("layer") === item.layer).toggleClass("layer-off", off);
    };
    box.append(b);
  }
}

function renderKey(): HTMLElement {
  const item = (cls: string, text: string) => el("span", { class: "ig-key-item" }, el("i", { class: `ig-sw ${cls}` }), text);
  return el(
    "div",
    { class: "ig-key muted" },
    item("impacted", "impacted"),
    item("exposed", "exposed"),
    item("at-risk", "at risk"),
    item("cause", "caused by"),
    item("fix", "fix"),
    item("similar", "similar")
  );
}

// ── staged reveal ────────────────────────────────────────────────────────────

function reveal(g: ImpactGraph, c: Core): void {
  const defs = toElements(g);
  const nodeDefs = new Map(defs.filter((d) => d.group === "nodes").map((d) => [d.data["id"] as string, d]));
  const edgeDefs = defs.filter((d) => d.group === "edges");
  const added = new Set<string>();

  const step = (wave: string[], first: boolean) => {
    if (c.destroyed()) return;
    const batch: ElementDefinition[] = [];
    for (const id of wave) {
      const d = nodeDefs.get(id);
      if (!d) continue;
      batch.push({ ...asDef(d), position: spawnPoint(c, g, id, added) });
      added.add(id);
    }
    for (const e of edgeDefs) {
      const s = e.data["source"] as string;
      const t = e.data["target"] as string;
      const id = e.data["id"] as string;
      if (added.has(s) && added.has(t) && c.getElementById(id).empty()) batch.push(asDef(e));
    }
    const eles = c.add(batch);
    eles.filter((x) => x.isNode() && hiddenLayers.has(x.data("layer"))).addClass("layer-off");
    if (!reduced) {
      eles.style("opacity", 0);
      eles.animate({ style: { opacity: 1 } }, { duration: FADE_MS, complete: () => eles.removeStyle("opacity") });
    }
    runLayout(c, first);
  };

  revealWaves(g).forEach((wave, i) => {
    if (i === 0) step(wave, true);
    else timers.push(window.setTimeout(() => step(wave, false), reduced ? 0 : i * WAVE_MS));
  });
  if (!reduced) timers.push(window.setInterval(() => pulse(c), PULSE_MS));
}

function asDef(d: ElementDef): ElementDefinition {
  return { group: d.group, data: { ...d.data } as ElementDefinition["data"], classes: d.classes };
}

// New nodes emerge from a neighbour that is already on screen, so the layout eases them outward.
function spawnPoint(c: Core, g: ImpactGraph, id: string, added: Set<string>): { x: number; y: number } {
  const link = g.edges.find((e) => (e.target === id && added.has(e.source)) || (e.source === id && added.has(e.target)));
  const anchor = link ? c.getElementById(link.target === id ? link.source : link.target) : c.getElementById(g.root);
  const base = anchor.nonempty() ? anchor.position() : { x: 0, y: 0 };
  const a = Math.random() * Math.PI * 2;
  return { x: base.x + Math.cos(a) * 24, y: base.y + Math.sin(a) * 24 };
}

function runLayout(c: Core, first: boolean): void {
  layout?.stop();
  layout = c.layout({
    name: "fcose",
    animate: !reduced,
    animationDuration: 550,
    animationEasing: "ease-out-cubic",
    randomize: first,
    fit: true,
    padding: 36,
    nodeDimensionsIncludeLabels: true,
    idealEdgeLength: () => 95,
    nodeRepulsion: () => 7000,
    nodeSeparation: 80,
  } as cytoscape.LayoutOptions);
  layout.run();
}

function pulse(c: Core): void {
  if (c.destroyed()) return;
  const half = PULSE_MS / 2;
  c.nodes(".impact-at_risk")
    .animate({ style: { "border-width": 5 } }, { duration: half, easing: "ease-in-out-sine", queue: true })
    .animate({ style: { "border-width": 2.5 } }, { duration: half, easing: "ease-in-out-sine", queue: true });
}

// ── interaction ──────────────────────────────────────────────────────────────

function wireInteraction(c: Core, panel: HTMLElement): void {
  c.on("mouseover", "node", (e) => {
    const n = e.target as NodeSingular;
    const near = n.closedNeighborhood();
    c.elements().not(near).addClass("dim");
    n.addClass("hl");
    c.container()!.style.cursor = n.hasClass("type-more") ? "default" : "pointer";
  });
  c.on("mouseout", "node", () => {
    c.elements().removeClass("dim hl");
    c.container()!.style.cursor = "";
  });
  c.on("tap", "node", (e) => {
    const n = e.target as NodeSingular;
    if (n.hasClass("type-more")) return;
    void openPanel(panel, n.id());
  });
  c.on("tap", (e) => {
    if (e.target === c) closePanel(panel);
  });
}

function closePanel(panel: HTMLElement): void {
  selectedId = null;
  panel.classList.remove("open");
  cy?.nodes().unselect();
}

async function openPanel(panel: HTMLElement, id: string): Promise<void> {
  const n = nodes.get(id);
  if (!n) return;
  selectedId = id;
  const close = el("button", { type: "button", class: "ig-close", "aria-label": "Close details" }, "×");
  close.onclick = () => closePanel(panel);
  const kind = [TYPE_NAMES[n.type] ?? n.type, n.impact ? IMPACT_NAMES[n.impact] : "", n.down ? "down" : "", n.status ?? ""]
    .filter(Boolean)
    .join(" · ");
  const body = el("div", { class: "ig-panel-body" });
  panel.replaceChildren(
    el("div", { class: "ig-panel-head" }, el("div", {}, el("div", { class: `ig-kind t-${n.type}` }, kind), el("h2", {}, n.label)), close),
    body
  );
  panel.classList.add("open");

  let rec = details.get(id) ?? (Object.keys(n.fields).length ? { fields: n.fields, url: n.url } : undefined);
  if (!rec) {
    loading(body, "Loading details…");
    try {
      if (!shell) throw new Error("Not connected to the host yet.");
      const r = await shell.call<{ fields: Record<string, string>; url?: string }>("impact_node_details", { id, type: n.type });
      rec = { fields: r.fields ?? {}, url: r.url ?? n.url };
      details.set(id, rec);
    } catch (err) {
      if (selectedId === id) banner(body, "error", errorMessage(err));
      return;
    }
    if (selectedId !== id) return;
  }
  renderFields(body, rec);
}

function renderFields(body: HTMLElement, rec: { fields: Record<string, string>; url?: string }): void {
  const dl = el("dl", { class: "ig-fields" });
  for (const [k, v] of Object.entries(rec.fields)) dl.append(el("dt", {}, prettyKey(k)), el("dd", {}, v || "—"));
  const kids: HTMLElement[] = [Object.keys(rec.fields).length ? dl : el("p", { class: "muted" }, "No fields to show.")];
  if (rec.url) {
    const url = rec.url;
    const open = el("button", { type: "button", class: "primary ig-open" }, "Open in ServiceNow");
    open.onclick = () => shell?.openLink(url);
    kids.push(open);
  }
  body.replaceChildren(...kids);
}

const prettyKey = (k: string) => k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

function teardown(): void {
  for (const t of timers) {
    clearTimeout(t);
    clearInterval(t);
  }
  timers = [];
  layout?.stop();
  layout = undefined;
  cy?.destroy();
  cy = undefined;
}

// Re-resolve colours when the host switches theme (the shell updates <html> attributes/styles).
new MutationObserver(() => cy?.style(stylesheet(readPalette()))).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-theme", "style", "class"],
});

// ── boot ─────────────────────────────────────────────────────────────────────

function onResult(s: Record<string, any> | undefined, isError: boolean): void {
  if (isError) {
    teardown();
    banner(root, "error", (s?.["message"] as string | undefined) ?? "The impact graph could not be built.");
    return;
  }
  if (s && Array.isArray(s["nodes"]) && Array.isArray(s["layers"])) render(s as ImpactGraph);
}

loading(root, "Connecting…");
try {
  shell = await createShell({ name: "impact-graph", onToolResult: onResult });
  if (!cy && !root.querySelector(".banner")) loading(root, "Tracing impact…");
} catch (err) {
  banner(root, "error", errorMessage(err));
}
