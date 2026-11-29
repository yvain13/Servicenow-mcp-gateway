export type NodeType = "incident" | "change" | "problem" | "ci" | "service" | "more";
export type Impact = "impacted" | "exposed" | "at_risk";
export type EdgeKind =
  | "caused_by"
  | "remediation"
  | "problem"
  | "affects_ci"
  | "in_service"
  | "depends_on"
  | "change_ci"
  | "similar";
export type LayerStatus = "ok" | "empty" | "restricted" | "error";

export interface GraphNode {
  id: string; // the record's sys_id; overflow nodes use `more:<layer>`
  type: NodeType;
  label: string;
  layer: number;
  status?: string;
  impact?: Impact; // services only
  down?: boolean; // services only
  score?: number;
  fields: Record<string, string>;
  url?: string;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: EdgeKind;
  reason?: string;
}

export interface GraphLayer {
  n: number;
  name: string;
  count: number;
  overflow: number;
  status: LayerStatus;
  note?: string;
}

export interface ImpactGraph {
  root: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  layers: GraphLayer[];
  summary: string;
  counts?: { caused?: number; impacted?: number; downstream?: number }; // true totals for change roots, overflow included
}
