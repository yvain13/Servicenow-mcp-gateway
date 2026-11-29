import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeSN } from "./fake-sn.js";
import { ctxFor } from "./helpers.js";
import { SNError } from "../src/sn-client.js";
import { clearCmdbCache } from "../src/handlers/impact/cmdb.js";
import { COLUMNS, type Row } from "../src/handlers/impact/columns.js";
import { incidentGraph } from "../src/handlers/impact/traverse.js";
import { summarize } from "../src/handlers/impact/summary.js";
import type { ImpactGraph } from "../src/handlers/impact/types.js";

const fake = new FakeSN();
let sn: ReturnType<typeof ctxFor>["sn"];
let depends: any;
const NOW = new Date("2026-11-29T12:00:00Z");
const OPTS = { days: 30, now: NOW };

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
function service(name: string, extra: Row = {}): string {
  const row = fake.insert("cmdb_ci", {
    name,
    sys_class_name: "cmdb_ci_service",
    operational_status: "1",
    operational_status__display: "Operational",
    ...extra,
  });
  fake.insert("cmdb_ci_service", { ...row });
  return row["sys_id"];
}
function rel(child: string, parent: string) {
  fake.insert("cmdb_rel_ci", { child, parent, type: depends["sys_id"] });
}
function incident(row: Row): string {
  return fake.insert("incident", row)["sys_id"];
}
async function root(id: string): Promise<Row> {
  return sn.get("incident", id, {
    fields: [...COLUMNS.incident, "sys_id", "caused_by", "problem_id", "rfc", "category"],
    displayValue: "all",
  });
}

// INC0101 on mail-srv-01 / Email, caused by CHG0030 whose task_ci touches mail-srv-02 (Calendar).
// SharePoint depends on Email. INC0107 same CI 3 days ago, INC0200 same CI 60 days ago.
function fixture(over: Row = {}) {
  const srv1 = ci("mail-srv-01");
  const srv2 = ci("mail-srv-02");
  const email = service("Email", { busines_criticality: "1 - most critical" });
  const calendar = service("Calendar", { operational_status: "2", operational_status__display: "Non-Operational" });
  const sharepoint = service("SharePoint", { busines_criticality: "2 - somewhat critical" });
  fake.insert("svc_ci_assoc", { ci_id: srv1, service_id: email });
  rel(srv2, calendar);
  rel(email, sharepoint);
  const chg = fake.insert("change_request", {
    number: "CHG0030",
    short_description: "Patch mail cluster",
    state: "-1",
    state__display: "Implement",
    cmdb_ci: srv1,
  })["sys_id"];
  fake.insert("task_ci", { task: chg, ci_item: srv2 });
  const inc = incident({
    number: "INC0101",
    short_description: "Email delivery delayed for all users",
    state: "2",
    state__display: "In Progress",
    category: "email",
    cmdb_ci: srv1,
    business_service: email,
    caused_by: chg,
    opened_at: "2026-11-29 10:00:00",
    active: "true",
    ...over,
  });
  incident({ number: "INC0107", short_description: "Outlook slow", cmdb_ci: srv1, category: "network", opened_at: "2026-11-26 12:00:00" });
  incident({ number: "INC0200", short_description: "Old one", cmdb_ci: srv1, opened_at: "2026-09-30 12:00:00" });
  incident({ number: "INC0110", short_description: "Email delivery failing for users", category: "email", opened_at: "2026-11-24 12:00:00" });
  incident({ number: "INC0111", short_description: "Printer jam", category: "email", opened_at: "2026-11-25 12:00:00" });
  return { srv1, srv2, email, calendar, sharepoint, chg, inc };
}

const inLayer = (g: ImpactGraph, n: number) => g.nodes.filter((x) => x.layer === n);
const layer = (g: ImpactGraph, n: number) => g.layers.find((l) => l.n === n)!;
const node = (g: ImpactGraph, label: string) => g.nodes.find((x) => x.label === label);

describe("incidentGraph", () => {
  it("builds the story layers", async () => {
    const f = fixture();
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(g.root).toBe(f.inc);
    expect(g.layers.map((l) => l.name)).toEqual([
      "Incident", "Where it hurts", "Cause", "Change reach", "Similar incidents", "At risk",
    ]);
    expect(inLayer(g, 1).map((n) => n.label)).toEqual(["INC0101"]);

    const l2 = inLayer(g, 2);
    expect(l2.find((n) => n.label === "Email")).toMatchObject({ type: "service", impact: "impacted", down: false });
    expect(l2.find((n) => n.label === "mail-srv-01")).toMatchObject({ type: "ci" });
    expect(g.edges).toContainEqual({ source: f.inc, target: f.srv1, kind: "affects_ci" });
    expect(g.edges).toContainEqual(expect.objectContaining({ source: f.inc, target: f.email, kind: "in_service" }));
    expect(g.edges).toContainEqual(expect.objectContaining({ source: f.srv1, target: f.email, kind: "in_service", reason: expect.stringContaining("mail-srv-01") }));

    expect(inLayer(g, 3)).toEqual([expect.objectContaining({ label: "CHG0030", type: "change", status: "Implement" })]);
    expect(g.edges).toContainEqual(expect.objectContaining({ source: f.inc, target: f.chg, kind: "caused_by" }));

    const l4 = inLayer(g, 4);
    expect(l4.find((n) => n.label === "mail-srv-02")).toMatchObject({ type: "ci" });
    expect(l4.find((n) => n.label === "Calendar")).toMatchObject({ type: "service", impact: "exposed", down: true });
    expect(g.edges).toContainEqual(expect.objectContaining({ source: f.chg, target: f.srv2, kind: "change_ci" }));
    expect(g.edges).toContainEqual(expect.objectContaining({ source: f.srv2, target: f.calendar, kind: "in_service" }));

    expect(inLayer(g, 5).map((n) => n.label)).toEqual(["INC0107", "INC0110"]);
    expect(node(g, "INC0200")).toBeUndefined();
    expect(node(g, "INC0111")).toBeUndefined();
    expect(g.edges.filter((e) => e.kind === "similar").map((e) => e.reason)).toEqual(["same CI", "similar text"]);

    const sp = node(g, "SharePoint")!;
    expect(sp).toMatchObject({ layer: 6, type: "service", impact: "at_risk" });
    expect(sp.score).toBeGreaterThanOrEqual(1);
    expect(g.edges).toContainEqual({ source: f.email, target: f.sharepoint, kind: "depends_on", reason: "depends on Email" });

    for (const n of g.nodes) {
      expect(n.url).toContain(`sys_id=${n.id}`);
      expect(Object.keys(n.fields).length).toBeGreaterThan(0);
    }
    expect(g.layers.every((l) => l.status === "ok")).toBe(true);
  });

  it("rfc is remediation not cause", async () => {
    const f = fixture({ caused_by: "", rfc: "" });
    fake.find("incident", f.inc)!["rfc"] = f.chg;
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(g.edges).toContainEqual({ source: f.inc, target: f.chg, kind: "remediation", reason: "raised to fix" });
    expect(g.edges.some((e) => e.kind === "caused_by")).toBe(false);
    expect(inLayer(g, 4)).toEqual([]);
    expect(summarize(g)).not.toContain("caused by");
  });

  it("cmdb_ci that is a service", async () => {
    const f = fixture({ business_service: "" });
    fake.find("incident", f.inc)!["cmdb_ci"] = f.email;
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(node(g, "Email")).toMatchObject({ layer: 2, type: "service", impact: "impacted" });
    expect(g.edges).toContainEqual({ source: f.inc, target: f.email, kind: "affects_ci" });
  });

  it("at-risk excludes services with an open incident", async () => {
    const f = fixture();
    incident({ number: "INC0300", short_description: "SharePoint down", business_service: f.sharepoint, active: "true", opened_at: "2026-10-01 00:00:00" });
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(node(g, "SharePoint")).toBeUndefined();
    expect(layer(g, 6).status).toBe("empty");
  });

  it("sparse incident", async () => {
    const id = incident({ number: "INC0101", short_description: "Something", opened_at: "2026-11-29 10:00:00" });
    const g = await incidentGraph(sn, await root(id), OPTS);
    expect(g.nodes.map((n) => n.id)).toEqual([id]);
    expect(g.layers.filter((l) => l.n > 1).map((l) => l.status)).toEqual(["empty", "empty", "empty", "empty", "empty"]);
    const s = summarize(g);
    expect(s).toContain("Not recorded: Where it hurts, Cause, Change reach, Similar incidents, At risk");
    expect(s.split("\n")[0]).toBe("INC0101: 0 services impacted · 0 similar incidents · 0 services at risk");
  });

  it("fan-out is capped", async () => {
    const srv1 = ci("mail-srv-01");
    for (let i = 0; i < 40; i++) fake.insert("svc_ci_assoc", { ci_id: srv1, service_id: service(`Svc ${i}`) });
    const id = incident({ number: "INC0101", short_description: "x", cmdb_ci: srv1, opened_at: "2026-11-29 10:00:00" });
    const g = await incidentGraph(sn, await root(id), OPTS);
    expect(layer(g, 2)).toMatchObject({ count: 15, overflow: 26 });
    expect(inLayer(g, 2).filter((n) => n.type === "service")).toHaveLength(14);
    expect(g.nodes.find((n) => n.id === "more:2")).toMatchObject({ type: "more", label: "+26 more" });
    expect(summarize(g).split("\n")[0]).toBe("INC0101: 40 services impacted · 0 similar incidents · 0 services at risk");
  });

  it("restricted cause", async () => {
    const f = fixture({ caused_by: "0123456789abcdef0123456789abcdef" });
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(layer(g, 3)).toMatchObject({ status: "restricted", note: "caused_by is set but you can't read that record" });
    expect(summarize(g)).toContain("Restricted: Cause: caused_by is set but you can't read that record");
  });

  it("restricted cmdb_ci", async () => {
    const f = fixture({ cmdb_ci: "0123456789abcdef0123456789abcdef" });
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(layer(g, 2)).toMatchObject({ status: "restricted", note: "cmdb_ci is set but you can't read that record" });
    expect(node(g, "Email")).toMatchObject({ layer: 2, impact: "impacted" });
  });

  it("summary first line", async () => {
    const f = fixture();
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    const lines = g.summary.split("\n");
    expect(lines[0]).toBe("INC0101: caused by CHG0030 · 1 service impacted · 2 similar incidents · 1 service at risk");
    expect(g.summary).toBe(summarize(g));
    expect(lines).toEqual([
      lines[0],
      "Impacted services: Email",
      'Caused by: CHG0030 "Patch mail cluster" (Implement)',
      "Change also touches: mail-srv-02 → Calendar (exposed)",
      "Similar incidents: INC0107 (same CI), INC0110 (similar text)",
      "At risk: SharePoint (depends on Email, score 4)",
    ]);
  });

  it("a failing wave marks its layer error", async () => {
    const f = fixture();
    const failing = Object.create(sn);
    failing.list = (table: string, ...rest: any[]) =>
      table === "task_ci" ? Promise.reject(new SNError(500, null, "ServiceNow returned 500: boom")) : (sn.list as any)(table, ...rest);
    const g = await incidentGraph(failing, await root(f.inc), OPTS);
    expect(layer(g, 4)).toMatchObject({ status: "error", note: "ServiceNow returned 500: boom" });
    expect(layer(g, 5).status).toBe("ok");
    expect(layer(g, 6).status).toBe("ok");
    expect(summarize(g)).toContain("Errors: Change reach: ServiceNow returned 500: boom");
  });
});
