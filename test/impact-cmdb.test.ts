import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeSN } from "./fake-sn.js";
import { ctxFor } from "./helpers.js";
import { clearCmdbCache, fetchCmdb, parentsOf, relTypeIds, walkUp } from "../src/handlers/impact/cmdb.js";

const fake = new FakeSN();
let sn: ReturnType<typeof ctxFor>["sn"];
let depends: any;

beforeAll(async () => {
  await fake.start();
  sn = ctxFor(fake).sn;
});
afterAll(async () => {
  await fake.stop();
});
beforeEach(() => {
  fake.tables = {};
  fake.calls = [];
  clearCmdbCache();
  depends = fake.insert("cmdb_rel_type", { name: "Depends on::Used by" });
  fake.insert("cmdb_rel_type", { name: "Runs on::Runs" });
  fake.insert("cmdb_rel_type", { name: "Contains::Contained by" });
});

function ci(name: string): string {
  return fake.insert("cmdb_ci", { name, sys_class_name: "cmdb_ci_server" })["sys_id"];
}
function service(name: string): string {
  const row = fake.insert("cmdb_ci", { name, sys_class_name: "cmdb_ci_service" });
  fake.insert("cmdb_ci_service", { ...row });
  return row["sys_id"];
}
function rel(child: string, parent: string, type = depends["sys_id"]) {
  fake.insert("cmdb_rel_ci", { child, parent, type });
}

describe("impact cmdb helpers", () => {
  it("fetchCmdb classifies services by cmdb_ci_service membership", async () => {
    const s = ci("srv1");
    const svc = service("Email");
    const m = await fetchCmdb(sn, [s, svc, "nope"]);
    expect(m.get(s)?.type).toBe("ci");
    expect(m.get(svc)?.type).toBe("service");
    expect(m.has("nope")).toBe(false);
  });

  it("parentsOf follows only the three relationship types", async () => {
    const c = ci("c"), p1 = ci("p1"), p2 = ci("p2");
    const cluster = fake.insert("cmdb_rel_type", { name: "Cluster of::Cluster" });
    rel(c, p1);
    rel(c, p2, cluster["sys_id"]);
    const out = await parentsOf(sn, [c]);
    expect(out).toEqual([{ child: c, parent: p1, via: "rel" }]);
  });

  it("parentsOf includes svc_ci_assoc and survives its absence", async () => {
    const c = ci("c"), p = ci("p"), svc = service("S");
    rel(c, p);
    fake.insert("svc_ci_assoc", { ci_id: c, service_id: svc });
    const out = await parentsOf(sn, [c]);
    expect(out).toContainEqual({ child: c, parent: svc, via: "assoc" });
    expect(out).toContainEqual({ child: c, parent: p, via: "rel" });

    const failing = Object.create(sn);
    failing.list = (table: string, ...rest: any[]) =>
      table === "svc_ci_assoc" ? Promise.reject(new Error("500")) : (sn.list as any)(table, ...rest);
    const out2 = await parentsOf(failing, [c]);
    expect(out2).toEqual([{ child: c, parent: p, via: "rel" }]);
  });

  it("walkUp terminates on cycles", async () => {
    const a = ci("A"), b = ci("B"), s = service("S");
    rel(a, b);
    rel(b, a);
    rel(b, s);
    const m = await walkUp(sn, [a], 5);
    expect([...m.keys()].sort()).toEqual([b, s].sort());
    expect(m.get(b)?.depth).toBe(1);
    expect(m.get(s)?.depth).toBe(2);
    expect(m.get(s)?.via).toEqual([b]);
    expect(m.get(s)?.from).toBe(a);
  });

  it("walkUp counts distinct paths", async () => {
    const a = ci("A"), b = ci("B"), s = service("S");
    rel(a, s);
    rel(b, s);
    const m = await walkUp(sn, [a, b], 3);
    expect(m.get(s)?.paths).toBe(2);
  });

  it("relTypeIds is cached", async () => {
    const first = await relTypeIds(sn);
    expect(first).toHaveLength(3);
    const n = fake.calls.filter((c) => c.path.includes("cmdb_rel_type")).length;
    await relTypeIds(sn);
    expect(fake.calls.filter((c) => c.path.includes("cmdb_rel_type")).length).toBe(n);
  });

  it("relTypeIds does not cache an empty result", async () => {
    fake.tables["cmdb_rel_type"] = [];
    expect(await relTypeIds(sn)).toEqual([]);
    fake.insert("cmdb_rel_type", { name: "Depends on::Used by" });
    expect(await relTypeIds(sn)).toHaveLength(1);
  });
});
