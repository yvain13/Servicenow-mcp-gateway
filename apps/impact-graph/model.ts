// Pure view model for the impact graph app: turns an ImpactGraph into Cytoscape element
// definitions, reveal waves, the header line and legend entries. No DOM, no cytoscape.
import type { GraphEdge, ImpactGraph, LayerStatus } from "../../src/handlers/impact/types";

export interface ElementDef {
  group: "nodes" | "edges";
  data: Record<string, unknown>;
  classes: string;
}

export interface LegendItem {
  layer: number;
  name: string;
  count: number;
  status: LayerStatus;
  note?: string;
}

const LABELLED: ReadonlySet<GraphEdge["kind"]> = new Set(["similar", "depends_on", "remediation"]);

export function toElements(g: ImpactGraph): ElementDef[] {
  const nodes: ElementDef[] = g.nodes.map((n) => {
    const classes = [`type-${n.type}`];
    if (n.id === g.root) classes.push("root");
    if (n.impact) classes.push(`impact-${n.impact}`);
    if (n.down) classes.push("down");
    return {
      group: "nodes",
      data: { id: n.id, label: n.label, type: n.type, layer: n.layer, ...(n.status ? { status: n.status } : {}) },
      classes: classes.join(" "),
    };
  });
  const edges: ElementDef[] = g.edges.map((e) => ({
    group: "edges",
    data: {
      id: `${e.kind}:${e.source}->${e.target}`,
      source: e.source,
      target: e.target,
      kind: e.kind,
      ...(LABELLED.has(e.kind) && e.reason ? { label: e.reason } : {}),
    },
    classes: `kind-${e.kind}`,
  }));
  return [...nodes, ...edges];
}

export function revealWaves(g: ImpactGraph): string[][] {
  const byLayer = new Map<number, string[]>();
  for (const n of g.nodes) {
    const list = byLayer.get(n.layer) ?? [];
    list.push(n.id);
    byLayer.set(n.layer, list);
  }
  return [...byLayer.entries()].sort((a, b) => a[0] - b[0]).map(([, ids]) => ids);
}

export function headerText(g: ImpactGraph): string {
  return g.summary.split("\n")[0] ?? "";
}

// Quiet wording for layers with nothing recorded (the server leaves their note unset).
const EMPTY_NOTES: Record<string, string> = {
  "Where it hurts": "no CI or service recorded",
  Cause: "no causing change recorded",
  "Change reach": "change touches nothing else",
  "What it touches": "no CIs recorded on the change",
  "What it caused": "no incidents caused",
  "Incident reach": "no further services reached",
  Downstream: "nothing depends on what it touches",
  "Similar incidents": "no similar incidents",
  "At risk": "no services at risk",
};

export function legendItems(g: ImpactGraph): LegendItem[] {
  return [...g.layers]
    .sort((a, b) => a.n - b.n)
    .map((l) => {
      const note = l.note ?? (l.status === "empty" ? (EMPTY_NOTES[l.name] ?? "nothing recorded") : undefined);
      return {
        layer: l.n,
        name: l.name,
        count: l.count + l.overflow,
        status: l.status,
        ...(note ? { note } : {}),
      };
    });
}
