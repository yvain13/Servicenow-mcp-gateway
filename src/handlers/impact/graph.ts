import type { GraphEdge, GraphLayer, GraphNode, ImpactGraph, LayerStatus } from "./types.js";

export const CAPS = { perLayer: 15, total: 80 };

export class GraphBuilder {
  private nodes = new Map<string, GraphNode>();
  private edges = new Map<string, GraphEdge>();
  private layers = new Map<number, GraphLayer>();
  private explicit = new Set<number>();

  constructor(private root: string) {}

  defineLayer(n: number, name: string): void {
    const cur = this.layers.get(n);
    if (cur) cur.name = name;
    else this.layers.set(n, { n, name, count: 0, overflow: 0, status: "empty" });
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  count(n: number): number {
    return this.layers.get(n)?.count ?? 0;
  }

  addNode(node: GraphNode): boolean {
    if (this.nodes.has(node.id)) return true;
    if (!this.layers.has(node.layer)) this.defineLayer(node.layer, `Layer ${node.layer}`);
    const layer = this.layers.get(node.layer)!;
    if (layer.count >= CAPS.perLayer || this.nodes.size >= CAPS.total) {
      layer.overflow++;
      return false;
    }
    this.nodes.set(node.id, node);
    layer.count++;
    return true;
  }

  addEdge(edge: GraphEdge): void {
    if (!this.nodes.has(edge.source) || !this.nodes.has(edge.target)) return;
    const key = `${edge.source}|${edge.target}|${edge.kind}`;
    if (!this.edges.has(key)) this.edges.set(key, edge);
  }

  setStatus(n: number, status: LayerStatus, note?: string): void {
    if (!this.layers.has(n)) this.defineLayer(n, `Layer ${n}`);
    const layer = this.layers.get(n)!;
    layer.status = status;
    if (note !== undefined) layer.note = note;
    this.explicit.add(n);
  }

  build(summary: string): ImpactGraph {
    const layers = [...this.layers.values()].sort((a, b) => a.n - b.n).map((l) => ({ ...l }));
    const nodes = [...this.nodes.values()];
    for (const l of layers) {
      if (!this.explicit.has(l.n)) l.status = l.count === 0 ? "empty" : "ok";
      if (l.overflow > 0) {
        nodes.push({ id: `more:${l.n}`, type: "more", label: `+${l.overflow} more`, layer: l.n, fields: {} });
      }
    }
    return { root: this.root, nodes, edges: [...this.edges.values()], layers, summary };
  }
}
