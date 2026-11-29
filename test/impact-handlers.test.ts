import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeSN } from "./fake-sn.js";
import { ctxFor } from "./helpers.js";
import { clearCmdbCache } from "../src/handlers/impact/cmdb.js";
import { handlers } from "../src/handlers/index.js";
import { impactHandlers, resolveRecord } from "../src/handlers/impact.js";

const fake = new FakeSN();
let ctx: ReturnType<typeof ctxFor>;

beforeAll(async () => {
  await fake.start();
  ctx = ctxFor(fake);
});
afterAll(async () => {
  await fake.stop();
});
beforeEach(() => {
  fake.tables = {};
  fake.calls = [];
  clearCmdbCache();
  fake.insert("cmdb_rel_type", { name: "Depends on::Used by" });
});

describe("resolveRecord", () => {
  it("resolves lowercase numbers, sys_ids and unknowns", async () => {
    const inc = fake.insert("incident", { number: "INC0101", short_description: "x" });
    const chg = fake.insert("change_request", { number: "CHG0030", short_description: "y" });
    expect((await resolveRecord(ctx.sn, " inc0101 "))?.type).toBe("incident");
    expect((await resolveRecord(ctx.sn, "CHG0030"))?.type).toBe("change");
    expect((await resolveRecord(ctx.sn, chg["sys_id"]))?.type).toBe("change");
    expect((await resolveRecord(ctx.sn, inc["sys_id"]))?.type).toBe("incident");
    expect(await resolveRecord(ctx.sn, "hello")).toBeNull();

    const res = await impactHandlers["impact.graph"].fn({ record: "INC9999" }, ctx);
    expect(res.isError).toBe(true);
    expect((res.structured as any).error).toBe("not_found");
  });
});

describe("impact.graph", () => {
  it("returns summary text and structured graph", async () => {
    fake.insert("incident", { number: "INC0101", short_description: "Email down", opened_at: "2026-11-29 10:00:00" });
    const res = await impactHandlers["impact.graph"].fn({ record: "INC0101", days: 9999 }, ctx);
    expect(res.isError).toBeFalsy();
    const g = res.structured as any;
    expect(g.nodes.length).toBeGreaterThan(0);
    expect(res.text).toBe(g.summary);
    expect(res.text).toContain("INC0101");
  });
});

describe("impact.details", () => {
  it("returns only curated fields", async () => {
    const row = fake.insert("problem", { number: "PRB1", short_description: "root", state: "1", secret_col: "nope" });
    const res = await impactHandlers["impact.details"].fn({ id: row["sys_id"], type: "problem" }, ctx);
    const s = res.structured as any;
    expect(s.fields.number).toBe("PRB1");
    expect(s.fields.secret_col).toBeUndefined();
    expect(s.url).toContain(`problem.do?sys_id=${row["sys_id"]}`);
    const miss = await impactHandlers["impact.details"].fn({ id: "0".repeat(32), type: "ci" }, ctx);
    expect(miss.isError).toBe(true);
  });
});

describe("seed", () => {
  it("has the impact-graph server", () => {
    const seed = JSON.parse(readFileSync("data/store.seed.json", "utf8"));
    const s = seed.servers.find((x: any) => x.name === "impact-graph");
    expect(s).toMatchObject({ port: 7840, addedIn: "0.3.0" });
    expect(s.tools.map((t: any) => t.name)).toEqual(["impact_graph", "impact_node_details"]);
    for (const t of s.tools) expect(handlers[t.handler]).toBeDefined();
    const ports = seed.servers.map((x: any) => x.port);
    expect(new Set(ports).size).toBe(ports.length);
  });
});
