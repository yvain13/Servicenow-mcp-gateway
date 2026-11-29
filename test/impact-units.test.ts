import { describe, expect, it } from "vitest";
import { GraphBuilder } from "../src/handlers/impact/graph.js";
import { COLUMNS, toFields } from "../src/handlers/impact/columns.js";
import { criticalityWeight, riskScore, textMatches } from "../src/handlers/impact/similar.js";
import type { GraphNode } from "../src/handlers/impact/types.js";

const svc = (id: string, layer: number): GraphNode => ({ id, type: "service", label: id, layer, fields: {} });

describe("GraphBuilder", () => {
  it("caps a layer at 15 and adds a more node", () => {
    const b = new GraphBuilder("root");
    b.defineLayer(2, "Services");
    for (let i = 0; i < 40; i++) b.addNode(svc(`s${i}`, 2));
    const g = b.build("");
    expect(g.nodes.filter((n) => n.layer === 2 && n.type === "service")).toHaveLength(15);
    expect(g.nodes).toContainEqual(expect.objectContaining({ id: "more:2", type: "more", label: "+25 more" }));
    expect(g.layers[0]!.overflow).toBe(25);
  });

  it("never exceeds 80 nodes in total", () => {
    const b = new GraphBuilder("root");
    for (let l = 1; l <= 7; l++) b.defineLayer(l, `L${l}`);
    for (let l = 1; l <= 7; l++) for (let i = 0; i < 15; i++) b.addNode(svc(`n${l}-${i}`, l));
    const g = b.build("");
    expect(g.nodes.filter((n) => n.type !== "more")).toHaveLength(80);
  });

  it("marks layers empty unless a status was set", () => {
    const b = new GraphBuilder("root");
    b.defineLayer(1, "A");
    b.defineLayer(3, "C");
    b.defineLayer(4, "D");
    b.addNode(svc("a", 1));
    b.setStatus(4, "restricted", "x");
    const g = b.build("");
    expect(g.layers.find((l) => l.n === 1)!.status).toBe("ok");
    expect(g.layers.find((l) => l.n === 3)!.status).toBe("empty");
    expect(g.layers.find((l) => l.n === 4)).toMatchObject({ status: "restricted", note: "x" });
  });

  it("dedupes edges and drops dangling ones", () => {
    const b = new GraphBuilder("a");
    b.defineLayer(1, "A");
    b.addNode(svc("a", 1));
    b.addNode(svc("b", 1));
    b.addEdge({ source: "a", target: "b", kind: "depends_on" });
    b.addEdge({ source: "a", target: "b", kind: "depends_on" });
    b.addEdge({ source: "a", target: "zzz", kind: "depends_on" });
    expect(b.build("").edges).toHaveLength(1);
  });
});

describe("toFields", () => {
  it("returns only curated columns", () => {
    const row: Record<string, any> = {};
    for (let i = 0; i < 30; i++) row[`f${i}`] = { value: `v${i}`, display_value: `d${i}` };
    row["number"] = { value: "INC1", display_value: "INC1" };
    const f = toFields(row, "incident");
    expect(Object.keys(f)).toEqual(COLUMNS.incident);
    expect(f["number"]).toBe("INC1");
  });
});

describe("similar-incident matching and risk score", () => {
  it("matches texts sharing at least two keywords", () => {
    expect(textMatches("Email server down in London", "London email outage")).toBe(true);
    expect(textMatches("Email server down in London", "Printer jam")).toBe(false);
  });

  it("handles non-ASCII letters", () => {
    expect(textMatches("Störung Mailserver Berlin", "Mailserver Berlin langsam")).toBe(true);
  });

  it("handles non-Latin text", () => {
    expect(textMatches("сервер почта недоступен", "почта сервер медленно")).toBe(true);
  });

  it("does not match on exactly one shared keyword", () => {
    expect(textMatches("Email server down", "Email printer jam")).toBe(false);
  });

  it("weights criticality and scores risk", () => {
    expect(criticalityWeight("1 - most critical")).toBe(4);
    expect(criticalityWeight("")).toBe(0);
    expect(riskScore(2, "2 - somewhat critical")).toBe(5);
  });
});
