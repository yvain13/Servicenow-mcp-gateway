import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeSN } from "./fake-sn.js";
import { ctxFor } from "./helpers.js";
import { SNError } from "../src/sn-client.js";
import { clearCmdbCache } from "../src/handlers/impact/cmdb.js";
import { COLUMNS, type Row } from "../src/handlers/impact/columns.js";
import { changeGraph, incidentGraph } from "../src/handlers/impact/traverse.js";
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

  it("at-risk edge starts at the immediate dependency (2 hops)", async () => {
    const f = fixture();
    const hr = service("HR Portal");
    rel(f.sharepoint, hr);
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(node(g, "HR Portal")).toMatchObject({ layer: 6, impact: "at_risk" });
    expect(g.edges).toContainEqual({ source: f.sharepoint, target: hr, kind: "depends_on", reason: "depends on SharePoint" });
    expect(g.edges).toContainEqual({ source: f.email, target: f.sharepoint, kind: "depends_on", reason: "depends on Email" });
  });

  it("at-risk edge notes skipped hops when the intermediates are not shown (3 hops)", async () => {
    const f = fixture();
    const a = ci("app-01");
    const b = ci("app-02");
    const svc = service("Payroll");
    rel(f.srv1, a);
    rel(a, b);
    rel(b, svc);
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(node(g, "Payroll")).toMatchObject({ layer: 6, impact: "at_risk" });
    expect(g.edges).toContainEqual({ source: f.srv1, target: svc, kind: "depends_on", reason: "depends on app-02 (via 2 hops)" });
  });

  it("similar-incident queries are ordered newest first", async () => {
    const f = fixture();
    await incidentGraph(sn, await root(f.inc), OPTS);
    const qs = fake.calls.filter((c) => c.path.endsWith("/incident") && String(c.query["sysparm_query"]).includes("opened_at>=")).map((c) => String(c.query["sysparm_query"]));
    expect(qs).toHaveLength(3);
    for (const q of qs) expect(q).toContain("^ORDERBYDESCopened_at");
  });

  it("only Non-Operational and Repair statuses are down", async () => {
    const f = fixture();
    const ready = service("Ready Svc", { operational_status: "6", operational_status__display: "Ready" });
    const repair = service("Repair Svc", { operational_status: "3", operational_status__display: "Repair in progress" });
    fake.insert("svc_ci_assoc", { ci_id: f.srv1, service_id: ready });
    fake.insert("svc_ci_assoc", { ci_id: f.srv1, service_id: repair });
    const g = await incidentGraph(sn, await root(f.inc), OPTS);
    expect(node(g, "Ready Svc")?.down).toBe(false);
    expect(node(g, "Repair Svc")?.down).toBe(true);
    expect(node(g, "Calendar")?.down).toBe(true);
  });

  it("a 403 on the causing change is restricted, later refs are still read, wave 4 survives", async () => {
    const f = fixture();
    const prob = fake.insert("problem", { number: "PRB1", short_description: "p" })["sys_id"];
    fake.find("incident", f.inc)!["problem_id"] = prob;
    const forbid = Object.create(sn);
    forbid.get = (table: string, id: string, ...rest: any[]) =>
      table === "problem" ? Promise.reject(new SNError(403, null, "forbidden")) : (sn.get as any)(table, id, ...rest);
    const g = await incidentGraph(forbid, await root(f.inc), OPTS);
    expect(layer(g, 3)).toMatchObject({ status: "restricted", note: "problem_id is set but you can't read that record" });
    expect(node(g, "CHG0030")).toBeDefined();
    expect(node(g, "Calendar")).toMatchObject({ layer: 4, impact: "exposed" });
  });

  it("a wave-3 failure after the causing change is fetched still lets wave 4 run", async () => {
    const f = fixture();
    const prob = fake.insert("problem", { number: "PRB1", short_description: "p" })["sys_id"];
    fake.find("incident", f.inc)!["problem_id"] = prob;
    const failing = Object.create(sn);
    failing.get = (table: string, id: string, ...rest: any[]) =>
      table === "problem" ? Promise.reject(new SNError(500, null, "boom")) : (sn.get as any)(table, id, ...rest);
    const g = await incidentGraph(failing, await root(f.inc), OPTS);
    expect(layer(g, 3).status).toBe("error");
    expect(node(g, "Calendar")).toMatchObject({ layer: 4, impact: "exposed" });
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

describe("changeGraph", () => {
  const chgRoot = (id: string) =>
    sn.get("change_request", id, { fields: [...COLUMNS.change, "sys_id", "cmdb_ci"], displayValue: "all" });
  const changeFixture = () => {
    const f = fixture();
    // INC0101 is caused_by the change; add a second caused incident on srv2 / Calendar and a same-CI incident that is only caused by it.
    const inc2 = incident({
      number: "INC0102",
      short_description: "Calendar sync broken",
      state: "1",
      state__display: "New",
      cmdb_ci: f.srv2,
      business_service: f.calendar,
      caused_by: f.chg,
      opened_at: "2026-11-29 11:00:00",
    });
    return { ...f, inc2 };
  };

  it("change root story", async () => {
    const f = changeFixture();
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(g.layers.map((l) => l.name)).toEqual([
      "Change", "What it touches", "What it caused", "Downstream", "Similar incidents", "At risk",
    ]);
    expect(inLayer(g, 1).map((n) => n.label)).toEqual(["CHG0030"]);
    expect(inLayer(g, 2).map((n) => n.label).sort()).toEqual(["Calendar", "Email", "mail-srv-01", "mail-srv-02"]);
    expect(inLayer(g, 3).map((n) => n.label).sort()).toEqual(["INC0101", "INC0102"]);
    expect(g.edges.filter((e) => e.kind === "caused_by" && e.source === f.chg)).toHaveLength(2);
    // incident reach: only what is not already shown (nothing new here)
    expect(layer(g, 4).status).toBe("empty");
    // INC0107 is on the same CI but not linked; INC0200 is outside the window
    expect(inLayer(g, 5).map((n) => n.label)).toEqual(["INC0107"]);
    expect(g.edges.find((e) => e.kind === "similar")).toMatchObject({ source: f.chg, reason: "same CI" });
    expect(node(g, "SharePoint")?.impact).toBe("at_risk");
  });

  it("incident reach adds CIs and services not already shown", async () => {
    const f = changeFixture();
    const other = ci("db-01");
    const billing = service("Billing");
    incident({ number: "INC0103", short_description: "Billing down", cmdb_ci: other, business_service: billing, rfc: f.chg, opened_at: "2026-11-29 09:00:00" });
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(inLayer(g, 4).map((n) => n.label).sort()).toEqual(["Billing", "db-01"]);
    expect(g.edges.find((e) => e.kind === "remediation")).toMatchObject({ reason: "raised to fix" });
    expect(node(g, "Billing")?.impact).toBe("impacted");
  });

  it("caused incident on the same CI gets no similar edge", async () => {
    const f = changeFixture();
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    const similar = g.edges.filter((e) => e.kind === "similar").map((e) => e.target);
    expect(similar).not.toContain(f.inc);
    expect(similar).not.toContain(f.inc2);
  });

  it("change summary first line", async () => {
    const f = changeFixture();
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(g.summary.split("\n")[0]).toBe("CHG0030: caused 2 incidents · 2 services impacted · 1 similar incident · 1 service at risk");
    expect(g.summary).toBe(summarize(g));
  });

  it("summary singular", async () => {
    const f = fixture();
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(g.summary.split("\n")[0]).toMatch(/^CHG0030: caused 1 incident · /);
  });
});

describe("changeGraph dependency reach", () => {
  const chgRoot = (id: string) => sn.get("change_request", id, { fields: [...COLUMNS.change, "sys_id", "cmdb_ci"], displayValue: "all" });
  // db-01 is the change CI; app-01 depends on it, web-01 depends on app-01 (2 hops).
  const depFixture = () => {
    const db = ci("db-01");
    const app = ci("app-01");
    const web = ci("web-01");
    const unrelated = ci("other-01");
    rel(db, app);
    rel(app, web);
    const chg = fake.insert("change_request", { number: "CHG0500", short_description: "Patch db", cmdb_ci: db })["sys_id"];
    const onDb = incident({ number: "INC0501", short_description: "db slow", cmdb_ci: db, active: "true", opened_at: "2026-11-28 10:00:00" });
    const onApp = incident({ number: "INC0502", short_description: "app errors", cmdb_ci: app, active: "true", opened_at: "2026-11-28 11:00:00" });
    const onWeb = incident({ number: "INC0503", short_description: "web 500s", cmdb_ci: web, active: "true", opened_at: "2026-11-28 12:00:00" });
    incident({ number: "INC0504", short_description: "closed", cmdb_ci: app, active: "false", opened_at: "2026-11-28 12:00:00" });
    incident({ number: "INC0505", short_description: "too old", cmdb_ci: app, active: "true", opened_at: "2026-09-01 12:00:00" });
    incident({ number: "INC0506", short_description: "elsewhere", cmdb_ci: unrelated, active: "true", opened_at: "2026-11-28 12:00:00" });
    return { db, app, web, chg, onDb, onApp, onWeb };
  };

  it("finds active incidents on CIs that depend on the change's CI, up to 2 hops", async () => {
    const f = depFixture();
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(inLayer(g, 4).map((n) => n.label).sort()).toEqual(["INC0502", "INC0503", "app-01", "web-01"]);
    expect(node(g, "INC0502")?.score).toBe(2);
    expect(node(g, "INC0503")?.score).toBe(1);
    expect(g.edges).toContainEqual({ source: f.db, target: f.app, kind: "depends_on", reason: "depends on db-01" });
    expect(g.edges).toContainEqual({ source: f.app, target: f.web, kind: "depends_on", reason: "depends on app-01" });
    expect(g.edges).toContainEqual({ source: f.onApp, target: f.app, kind: "affects_ci", reason: "depends on db-01" });
    // same-CI incident stays a similar incident; nothing is claimed as caused
    expect(inLayer(g, 5).map((n) => n.label)).toEqual(["INC0501"]);
    expect(g.edges.some((e) => e.kind === "caused_by")).toBe(false);
  });

  it("summarises dependency incidents without calling them caused", async () => {
    const f = depFixture();
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    const head = g.summary.split("\n")[0];
    expect(head).toMatch(/^CHG0500: caused 0 incidents · .* · 2 incidents via dependency · /);
    expect(g.summary).toContain("Via dependency: INC0502 on app-01 (depends on db-01, score 2), INC0503 on web-01 (depends on app-01 via 2 hops, score 1)");
  });

  it("affected CIs from task_ci seed the walk too", async () => {
    const f = depFixture();
    const cache = ci("cache-01");
    const api = ci("api-01");
    rel(cache, api);
    fake.insert("task_ci", { task: f.chg, ci_item: cache });
    incident({ number: "INC0507", short_description: "api timeouts", cmdb_ci: api, active: "true", opened_at: "2026-11-28 12:00:00" });
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(node(g, "INC0507")).toMatchObject({ layer: 4, score: 2 });
  });

  it("dependent services with incidents are exposed", async () => {
    const f = depFixture();
    const svc = service("Ordering");
    rel(f.app, svc);
    const app2 = ci("app-02");
    rel(f.db, app2);
    const svc2 = service("Billing");
    rel(app2, svc2);
    incident({ number: "INC0508", short_description: "ordering down", business_service: svc2, active: "true", opened_at: "2026-11-28 12:00:00" });
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(node(g, "Billing")).toMatchObject({ layer: 4, impact: "exposed" });
    expect(node(g, "app-02")).toMatchObject({ layer: 4 });
    expect(node(g, "INC0508")).toMatchObject({ layer: 4, score: 1 });
  });
});

describe("changeGraph counts and batching", () => {
  const chgRoot = (id: string) => sn.get("change_request", id, { fields: [...COLUMNS.change, "sys_id", "cmdb_ci"], displayValue: "all" });

  it("headline counts caused incidents past the layer cap", async () => {
    const f = fixture();
    for (let i = 0; i < 15; i++) incident({ number: `INC09${i}`, short_description: "x", caused_by: f.chg, opened_at: "2026-11-29 09:00:00" });
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS); // 16 caused: INC0101 + 15
    expect(g.summary.split("\n")[0]).toMatch(/^CHG0030: caused 16 incidents · /);
    expect(layer(g, 3).overflow).toBeGreaterThan(0);
    expect(g.summary).toMatch(/Caused incidents: .*, \+\d+ more/);
  });

  it("headline counts only services, overflow included", async () => {
    const f = fixture();
    for (let i = 0; i < 20; i++) {
      const s = service(`Svc${i}`);
      rel(f.srv1, s);
    }
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    const head = g.summary.split("\n")[0];
    const total = Number(/· (\d+) services impacted/.exec(head)![1]);
    const detail = g.summary.split("\n").find((l) => l.startsWith("Impacted services: "))!;
    const shown = detail.replace(/, \+\d+ more$/, "").split(": ")[1]!.split(", ").length;
    const more = Number(/\+(\d+) more$/.exec(detail)?.[1] ?? 0);
    expect(shown + more).toBe(total);
    expect(total).toBeGreaterThan(15);
  });

  it("problems are read in one request", async () => {
    const f = fixture();
    const p1 = fake.insert("problem", { number: "PRB1", short_description: "a" })["sys_id"];
    const p2 = fake.insert("problem", { number: "PRB2", short_description: "b" })["sys_id"];
    incident({ number: "INC0301", caused_by: f.chg, problem_id: p1, opened_at: "2026-11-29 09:00:00" });
    incident({ number: "INC0302", caused_by: f.chg, problem_id: p1, opened_at: "2026-11-29 09:00:00" });
    incident({ number: "INC0303", rfc: f.chg, problem_id: p2, opened_at: "2026-11-29 09:00:00" });
    fake.calls = [];
    const g = await changeGraph(sn, await chgRoot(f.chg), OPTS);
    expect(fake.calls.filter((c) => c.path.includes("/problem"))).toHaveLength(1);
    expect(g.edges.filter((e) => e.kind === "problem")).toHaveLength(3);
    expect(g.nodes.filter((n) => n.type === "problem")).toHaveLength(2);
  });
});
