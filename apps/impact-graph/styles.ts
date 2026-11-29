// Cytoscape stylesheet for the impact graph. Cytoscape can't read CSS variables, so colours are
// resolved from the document (shell.css + style.css tokens) each time the stylesheet is built.
import type { NodeSingular, StylesheetJson } from "cytoscape";

const TOKENS = [
  "bg", "fg", "fg2", "line", "accent", "danger", "ok",
  "ig-incident", "ig-change", "ig-problem", "ig-ci", "ig-service", "ig-more",
  "ig-impacted", "ig-exposed", "ig-at-risk", "ig-edge",
] as const;
export type Palette = Record<(typeof TOKENS)[number], string>;

// Hosts may pass colours as light-dark(), oklch(), color-mix() etc. Cytoscape only parses
// hex/rgb/hsl and silently falls back to black, so let the browser resolve each token on a probe
// element (which applies var() and light-dark()), then flatten it to rgba() through a canvas.
let ctx2d: CanvasRenderingContext2D | null | undefined;
function toRgb(css: string): string | null {
  ctx2d ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!ctx2d) return null;
  ctx2d.clearRect(0, 0, 1, 1);
  ctx2d.fillStyle = "#010203"; // sentinel: an unparseable value leaves fillStyle unchanged
  ctx2d.fillStyle = css;
  if (ctx2d.fillStyle === "#010203" && css.replace(/\s/g, "") !== "#010203") return null;
  ctx2d.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx2d.getImageData(0, 0, 1, 1).data;
  return a === 255 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${((a ?? 0) / 255).toFixed(3)})`;
}

export function readPalette(from: Element = document.documentElement): Palette {
  const probe = document.createElement("span");
  probe.style.display = "none";
  from.appendChild(probe);
  const out = {} as Palette;
  try {
    for (const t of TOKENS) {
      probe.style.color = "";
      probe.style.color = `var(--${t}, #888888)`;
      const resolved = getComputedStyle(probe).color;
      out[t] = toRgb(resolved) ?? "#888888";
    }
  } finally {
    probe.remove();
  }
  return out;
}

const downLabel = (n: NodeSingular) => `${n.data("label")}  ▼ down`;

export function stylesheet(p: Palette): StylesheetJson {
  const type = (t: string, shape: string, color: string, size = 34) => ({
    selector: `node.type-${t}`,
    style: { shape, "background-color": color, "border-color": color, width: size, height: size },
  });
  return [
    {
      selector: "node",
      style: {
        label: "data(label)",
        "font-family": "system-ui, -apple-system, Segoe UI, sans-serif",
        "font-size": 11,
        "font-weight": 600,
        color: p.fg,
        "text-valign": "bottom",
        "text-margin-y": 5,
        "text-outline-color": p.bg,
        "text-outline-width": 2.5,
        "text-wrap": "ellipsis",
        "text-max-width": "130px",
        "background-opacity": 0.9,
        "border-width": 2,
        "border-opacity": 1,
        "overlay-padding": 6,
        "overlay-opacity": 0,
        "transition-property": "opacity, border-width, underlay-opacity",
        "transition-duration": 200,
        "min-zoomed-font-size": 6,
      },
    },
    type("incident", "ellipse", p["ig-incident"]),
    type("change", "diamond", p["ig-change"], 40),
    type("problem", "round-triangle", p["ig-problem"], 38),
    type("ci", "round-rectangle", p["ig-ci"], 30),
    type("service", "round-hexagon", p["ig-service"], 38),
    {
      selector: "node.type-more",
      style: {
        shape: "round-rectangle",
        width: 58,
        height: 22,
        "background-color": p.bg,
        "background-opacity": 1,
        "border-color": p["ig-more"],
        "border-style": "dashed",
        "border-width": 1.5,
        color: p.fg2,
        "font-weight": 500,
        "text-valign": "center",
        "text-margin-y": 0,
        "text-outline-width": 0,
      },
    },
    { selector: "node.impact-impacted", style: { "background-color": p["ig-impacted"], "border-color": p["ig-impacted"] } },
    { selector: "node.impact-exposed", style: { "background-color": p["ig-exposed"], "border-color": p["ig-exposed"] } },
    {
      selector: "node.impact-at_risk",
      style: {
        "background-color": p["ig-at-risk"],
        "background-opacity": 0.35,
        "border-color": p["ig-at-risk"],
        "border-style": "dashed",
        "border-width": 2.5,
      },
    },
    { selector: "node.down", style: { label: downLabel, color: p.danger } },
    {
      selector: "node.root",
      style: {
        width: 56,
        height: 56,
        "border-width": 5,
        "border-color": p.fg,
        "font-size": 13,
        "font-weight": 700,
        "underlay-color": p.accent,
        "underlay-padding": 7,
        "underlay-opacity": 0.18,
        "underlay-shape": "ellipse",
      },
    },
    {
      selector: "edge",
      style: {
        width: 1.6,
        "curve-style": "bezier",
        "line-color": p["ig-edge"],
        "target-arrow-color": p["ig-edge"],
        "target-arrow-shape": "triangle",
        "arrow-scale": 0.8,
        "font-size": 9,
        color: p.fg2,
        "text-rotation": "autorotate",
        "text-background-color": p.bg,
        "text-background-opacity": 1,
        "text-background-padding": "2px",
        "text-background-shape": "round-rectangle",
        "transition-property": "opacity",
        "transition-duration": 200,
        "min-zoomed-font-size": 7,
      },
    },
    { selector: "edge[label]", style: { label: "data(label)" } },
    { selector: "edge.kind-caused_by", style: { width: 2.6, "line-color": p.danger, "target-arrow-color": p.danger } },
    {
      selector: "edge.kind-remediation",
      style: { label: "fix", width: 2.2, "line-color": p.ok, "target-arrow-color": p.ok, color: p.ok, "line-style": "dashed" },
    },
    { selector: "edge.kind-similar", style: { "line-style": "dotted", width: 2, "target-arrow-shape": "none" } },
    { selector: "edge.kind-depends_on", style: { "line-color": p["ig-at-risk"], "target-arrow-color": p["ig-at-risk"] } },
    { selector: ".dim", style: { opacity: 0.12 } },
    { selector: "node.hl", style: { "underlay-color": p.accent, "underlay-padding": 6, "underlay-opacity": 0.22 } },
    { selector: "node:selected", style: { "underlay-color": p.accent, "underlay-padding": 8, "underlay-opacity": 0.35 } },
    { selector: ".layer-off", style: { display: "none" } },
  ] as StylesheetJson;
}
