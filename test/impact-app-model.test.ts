import { describe, expect, it } from "vitest";
import { headerText, legendItems, revealWaves, toElements } from "../apps/impact-graph/model.ts";
import type { ImpactGraph } from "../src/handlers/impact/types.js";

// The Task 4 incident story: INC0101 on mail-srv-01 / Email, caused by CHG0030 touching
// mail-srv-02 (Calendar, down), similar INC0107 / INC0110, SharePoint at risk.
const url = (t: string, id: string) => `https://x.service-now.com/${t}.do?sys_id=${id}`;
const graph: ImpactGraph = {
  root: "inc1",
  nodes: [
    { id: "inc1", type: "incident", label: "INC0101", layer: 1, status: "New", fields: { number: "INC0101" }, url: url("incident", "inc1") },
    { id: "srv1", type: "ci", label: "mail-srv-01", layer: 2, fields: { name: "mail-srv-01" }, url: url("cmdb_ci", "srv1") },
    { id: "email", type: "service", label: "Email", layer: 2, impact: "impacted", down: false, fields: { name: "Email" }, url: url("cmdb_ci", "email") },
    { id: "more:2", type: "more", label: "+3 more", layer: 2, fields: {} },
    { id: "chg", type: "change", label: "CHG0030", layer: 3, status: "Implement", fields: { number: "CHG0030" }, url: url("change_request", "chg") },
    { id: "srv2", type: "ci", label: "mail-srv-02", layer: 4, fields: { name: "mail-srv-02" }, url: url("cmdb_ci", "srv2") },
    { id: "cal", type: "service", label: "Calendar", layer: 4, impact: "exposed", down: true, fields: { name: "Calendar" }, url: url("cmdb_ci", "cal") },
    { id: "inc7", type: "incident", label: "INC0107", layer: 5, fields: { number: "INC0107" }, url: url("incident", "inc7") },
    { id: "inc10", type: "incident", label: "INC0110", layer: 5, fields: { number: "INC0110" }, url: url("incident", "inc10") },
    { id: "sp", type: "service", label: "SharePoint", layer: 6, impact: "at_risk", down: false, score: 4, fields: { name: "SharePoint" }, url: url("cmdb_ci", "sp") },
  ],
  edges: [
    { source: "inc1", target: "srv1", kind: "affects_ci" },
    { source: "inc1", target: "email", kind: "in_service" },
    { source: "inc1", target: "chg", kind: "caused_by" },
    { source: "chg", target: "srv2", kind: "change_ci" },
    { source: "srv2", target: "cal", kind: "in_service" },
    { source: "inc1", target: "inc7", kind: "similar", reason: "same CI" },
    { source: "inc1", target: "inc10", kind: "similar", reason: "similar text" },
    { source: "email", target: "sp", kind: "depends_on", reason: "depends on Email" },
    { source: "inc1", target: "chg", kind: "remediation", reason: "raised to fix" },
  ],
  layers: [
    { n: 1, name: "Incident", count: 1, overflow: 0, status: "ok" },
    { n: 2, name: "Where it hurts", count: 2, overflow: 3, status: "restricted", note: "cmdb_ci is set but you can't read that record" },
    { n: 3, name: "Cause", count: 1, overflow: 0, status: "ok" },
    { n: 4, name: "Change reach", count: 2, overflow: 0, status: "ok" },
    { n: 5, name: "Similar incidents", count: 2, overflow: 0, status: "ok" },
    { n: 6, name: "At risk", count: 1, overflow: 0, status: "ok" },
  ],
  summary: [
    "INC0101: caused by CHG0030 · 1 service impacted · 2 similar incidents · 1 service at risk",
    "Impacted services: Email",
  ].join("\n"),
};

const nodeEl = (id: string) => toElements(graph).find((e) => e.group === "nodes" && e.data["id"] === id)!;
const classes = (id: string) => nodeEl(id).classes.split(" ").sort();

describe("toElements", () => {
  it("root node classes", () => {
    expect(classes("inc1")).toEqual(["root", "type-incident"]);
  });

  it("at-risk service classes", () => {
    expect(classes("sp")).toEqual(["impact-at_risk", "type-service"]);
  });

  it("down service classes", () => {
    expect(classes("cal")).toEqual(["down", "impact-exposed", "type-service"]);
    expect(classes("email")).toEqual(["impact-impacted", "type-service"]);
  });

  it("node data carries the label and layer", () => {
    expect(nodeEl("cal").data).toMatchObject({ id: "cal", label: "Calendar", layer: 4, type: "service" });
    expect(classes("more:2")).toEqual(["type-more"]);
  });

  it("edges", () => {
    const edges = toElements(graph).filter((e) => e.group === "edges");
    expect(edges).toHaveLength(graph.edges.length);
    const ids = new Set(edges.map((e) => e.data["id"]));
    expect(ids.size).toBe(edges.length);
    const sim = edges.find((e) => e.data["target"] === "inc7")!;
    expect(sim).toMatchObject({ classes: "kind-similar", data: { source: "inc1", target: "inc7", label: "same CI" } });
    expect(edges.find((e) => e.classes === "kind-depends_on")!.data["label"]).toBe("depends on Email");
    expect(edges.find((e) => e.classes === "kind-remediation")!.data["label"]).toBe("raised to fix");
    expect(edges.find((e) => e.classes === "kind-caused_by")!.data["label"]).toBeUndefined();
  });
});

describe("revealWaves", () => {
  it("groups node ids by layer ascending", () => {
    const shuffled = { ...graph, nodes: [...graph.nodes].reverse() };
    expect(revealWaves(shuffled).map((w) => [...w].sort())).toEqual([
      ["inc1"],
      ["email", "more:2", "srv1"],
      ["chg"],
      ["cal", "srv2"],
      ["inc10", "inc7"],
      ["sp"],
    ]);
  });
});

describe("headerText", () => {
  it("equals the summary first line", () => {
    expect(headerText(graph)).toBe("INC0101: caused by CHG0030 · 1 service impacted · 2 similar incidents · 1 service at risk");
  });
});

describe("legendItems", () => {
  it("one item per layer, restricted keeps its note", () => {
    const items = legendItems(graph);
    expect(items.map((i) => i.layer)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(items[1]).toEqual({
      layer: 2,
      name: "Where it hurts",
      count: 5,
      status: "restricted",
      note: "cmdb_ci is set but you can't read that record",
    });
    expect(items[0]).toEqual({ layer: 1, name: "Incident", count: 1, status: "ok" });
  });

  it("empty layers get a quiet note", () => {
    const g: ImpactGraph = {
      ...graph,
      layers: graph.layers.map((l) => (l.n === 3 ? { ...l, count: 0, status: "empty" as const } : l)),
    };
    expect(legendItems(g)[2]).toEqual({ layer: 3, name: "Cause", count: 0, status: "empty", note: "no causing change recorded" });
  });
});
