// Read-only traversal that builds the layered impact graph. Each wave is a small
// reusable step over a shared Ctx so the change entry point can reuse them.
import { SNError, type SNClient } from "../../sn-client.js";
import { fetchCmdb, walkUp } from "./cmdb.js";
import { COLUMNS, TABLE, disp, labelOf, recordUrl, toFields, val, type Concept, type Row } from "./columns.js";
import { GraphBuilder } from "./graph.js";
import { MATCH_WEIGHT, riskScore, textMatches } from "./similar.js";
import { summarize } from "./summary.js";
import type { GraphNode, Impact, ImpactGraph } from "./types.js";

export interface TraverseOptions {
  days: number;
  now?: Date; // for tests; defaults to new Date()
}

type CmdbEntry = { type: "ci" | "service"; row: Row };

// Shared traversal state: the graph plus which ids landed in which role.
export interface Ctx {
  sn: SNClient;
  g: GraphBuilder;
  labels: Map<string, string>;
  impacted: Set<string>;
  exposed: Set<string>;
  cis: Set<string>;
  root: string;
  causing?: Row; // causing change, set as soon as it is fetched so later waves survive a wave-3 failure
}

export function newCtx(sn: SNClient, rootId: string): Ctx {
  return { sn, g: new GraphBuilder(rootId), labels: new Map(), impacted: new Set(), exposed: new Set(), cis: new Set(), root: rootId };
}

const restrictedNote = (field: string) => `${field} is set but you can't read that record`;

// Runs one wave; an SNError marks that layer as error and traversal continues.
export async function wave(ctx: Ctx, n: number, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof SNError)) throw err;
    ctx.g.setStatus(n, "error", err.message);
  }
}

function restrict(ctx: Ctx, n: number, field: string, notes: string[]): void {
  notes.push(restrictedNote(field));
  ctx.g.setStatus(n, "restricted", notes.join("; "));
}

export function sinceString(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().replace("T", " ").slice(0, 19);
}

export function taskNode(ctx: Ctx, concept: Concept, row: Row, layer: number, extra: Partial<GraphNode> = {}): boolean {
  const id = val(row, "sys_id");
  const label = labelOf(row, concept);
  ctx.labels.set(id, label);
  return ctx.g.addNode({
    id,
    type: concept as GraphNode["type"],
    label,
    layer,
    status: disp(row, "state") || undefined,
    fields: toFields(row, concept),
    url: recordUrl(ctx.sn.instanceUrl, TABLE[concept], id),
    ...extra,
  });
}

// Adds a CMDB record as a ci or service node; services carry impact and the down badge.
export function cmdbNode(ctx: Ctx, id: string, entry: CmdbEntry, layer: number, impact?: Impact, score?: number): boolean {
  const concept: Concept = entry.type;
  const label = labelOf(entry.row, concept);
  ctx.labels.set(id, label);
  const node: GraphNode = {
    id,
    type: concept,
    label,
    layer,
    fields: toFields(entry.row, concept),
    url: recordUrl(ctx.sn.instanceUrl, TABLE[concept], id),
  };
  if (score !== undefined) node.score = score;
  if (concept === "service") {
    if (impact) node.impact = impact;
    const status = val(entry.row, "operational_status");
    node.down = status === "2" || status === "3"; // Non-Operational / Repair in progress
  } else {
    ctx.cis.add(id);
  }
  return ctx.g.addNode(node);
}

// Services within one hop of `ids` that are not in `skip`; added as `impact` nodes in `layer`
// with an in_service edge from the CI they were reached from.
export async function addServicesOf(ctx: Ctx, ids: string[], layer: number, impact: Impact, skip: Set<string>): Promise<void> {
  if (!ids.length) return;
  const up = await walkUp(ctx.sn, ids, 1);
  const found = await fetchCmdb(ctx.sn, [...up.keys()]);
  for (const [id, hit] of up) {
    const entry = found.get(id);
    if (entry?.type !== "service") continue;
    const reason = `via ${ctx.labels.get(hit.from) ?? hit.from}`;
    if (!skip.has(id)) {
      (impact === "exposed" ? ctx.exposed : ctx.impacted).add(id);
      cmdbNode(ctx, id, entry, layer, impact);
    }
    ctx.g.addEdge({ source: hit.from, target: id, kind: "in_service", reason });
  }
}

// Wave 2 (incident): the CI, the business service and services 1 hop above the CI.
async function whereItHurts(ctx: Ctx, incident: Row, layer: number): Promise<void> {
  const root = val(incident, "sys_id");
  const ciId = val(incident, "cmdb_ci");
  const bsId = val(incident, "business_service");
  const found = await fetchCmdb(ctx.sn, [ciId, bsId].filter(Boolean));
  const notes: string[] = [];
  const ci = ciId ? found.get(ciId) : undefined;
  if (ciId && !ci) restrict(ctx, layer, "cmdb_ci", notes);
  if (ci) {
    if (ci.type === "service") ctx.impacted.add(ciId);
    cmdbNode(ctx, ciId, ci, layer, "impacted");
    ctx.g.addEdge({ source: root, target: ciId, kind: "affects_ci" });
  }
  const bs = bsId ? found.get(bsId) : undefined;
  if (bsId && !bs) restrict(ctx, layer, "business_service", notes);
  if (bs) {
    if (bs.type === "service") ctx.impacted.add(bsId);
    cmdbNode(ctx, bsId, bs, layer, "impacted");
    ctx.g.addEdge({ source: root, target: bsId, kind: "in_service", reason: "business service" });
  }
  if (ci) await addServicesOf(ctx, [ciId], layer, "impacted", ctx.impacted);
}

// Wave 3 (incident): causing change, problem, and the change raised to fix it.
async function cause(ctx: Ctx, incident: Row, layer: number): Promise<Row | null> {
  const root = val(incident, "sys_id");
  const notes: string[] = [];
  const changeFields = [...COLUMNS.change, "sys_id", "cmdb_ci"];
  const refs: { field: string; concept: Concept; fields: string[]; kind: "caused_by" | "problem" | "remediation" }[] = [
    { field: "caused_by", concept: "change", fields: changeFields, kind: "caused_by" },
    { field: "problem_id", concept: "problem", fields: [...COLUMNS.problem, "sys_id"], kind: "problem" },
    { field: "rfc", concept: "change", fields: changeFields, kind: "remediation" },
  ];
  let causing: Row | null = null;
  for (const ref of refs) {
    const id = val(incident, ref.field);
    if (!id) continue;
    let row: Row | null;
    try {
      row = await ctx.sn.get(TABLE[ref.concept], id, { fields: ref.fields, displayValue: "all" });
    } catch (err) {
      if (!(err instanceof SNError && err.status === 403)) throw err;
      row = null;
    }
    if (!row) {
      restrict(ctx, layer, ref.field, notes);
      continue;
    }
    if (ref.kind === "caused_by") ctx.causing = causing = row;
    taskNode(ctx, ref.concept, row, layer);
    ctx.g.addEdge({ source: root, target: id, kind: ref.kind, ...(ref.kind === "remediation" ? { reason: "raised to fix" } : {}) });
  }
  return causing;
}

// CIs a change touches: change_request.cmdb_ci plus task_ci rows. Added with change_ci edges,
// then their services (1 hop) not already impacted are added with `impact`.
export async function changeReach(ctx: Ctx, change: Row, layer: number, impact: Impact): Promise<void> {
  const changeId = val(change, "sys_id");
  const rows = await ctx.sn.list("task_ci", `task=${changeId}`, { fields: ["ci_item"], limit: 1000 });
  const ids = [...new Set([val(change, "cmdb_ci"), ...rows.map((r) => val(r, "ci_item"))].filter(Boolean))];
  const found = await fetchCmdb(ctx.sn, ids);
  const readable: string[] = [];
  for (const id of ids) {
    const entry = found.get(id);
    if (!entry) continue;
    readable.push(id);
    const isNewService = entry.type === "service" && !ctx.impacted.has(id) && !ctx.exposed.has(id);
    if (isNewService) (impact === "exposed" ? ctx.exposed : ctx.impacted).add(id);
    cmdbNode(ctx, id, entry, layer, isNewService ? impact : undefined);
    ctx.g.addEdge({ source: changeId, target: id, kind: "change_ci" });
  }
  await addServicesOf(ctx, readable, layer, impact, new Set([...ctx.impacted, ...ctx.exposed]));
}

export interface SimilarInput {
  rootId: string;
  ciIds: string[];
  serviceIds: string[];
  category: string;
  text: string;
  since: string;
  exclude?: Set<string>; // incident ids to skip (already in the graph)
}

// Other recent incidents sharing the CI, a service, or the category plus similar wording.
export async function similarIncidents(ctx: Ctx, input: SimilarInput, layer: number): Promise<void> {
  const tail = `^sys_id!=${input.rootId}^opened_at>=${input.since}^ORDERBYDESCopened_at`;
  const opts = { fields: [...COLUMNS.incident, "sys_id", "category"], limit: 50, displayValue: "all" as const };
  const queries: string[] = [];
  if (input.ciIds.length) queries.push(`cmdb_ciIN${input.ciIds.join(",")}`);
  if (input.serviceIds.length) queries.push(`business_serviceIN${input.serviceIds.join(",")}`);
  if (input.category) queries.push(`category=${input.category}`);
  const candidates = new Map<string, Row>();
  for (const q of queries) for (const row of await ctx.sn.list("incident", q + tail, opts)) candidates.set(val(row, "sys_id"), row);

  const ciSet = new Set(input.ciIds);
  const svcSet = new Set(input.serviceIds);
  const scored: { row: Row; reasons: string[]; score: number }[] = [];
  for (const row of candidates.values()) {
    if (input.exclude?.has(val(row, "sys_id"))) continue;
    const reasons: string[] = [];
    let score = 0;
    if (ciSet.has(val(row, "cmdb_ci"))) {
      reasons.push("same CI");
      score += MATCH_WEIGHT.same_ci;
    }
    if (svcSet.has(val(row, "business_service"))) {
      reasons.push("same service");
      score += MATCH_WEIGHT.same_service;
    }
    if (input.category && val(row, "category") === input.category && textMatches(input.text, disp(row, "short_description"))) {
      reasons.push("similar text");
      score += MATCH_WEIGHT.similar_text;
    }
    if (reasons.length) scored.push({ row, reasons, score });
  }
  scored.sort((a, b) => b.score - a.score || val(b.row, "opened_at").localeCompare(val(a.row, "opened_at")));
  for (const { row, reasons, score } of scored) {
    taskNode(ctx, "incident", row, layer, { score });
    ctx.g.addEdge({ source: input.rootId, target: val(row, "sys_id"), kind: "similar", reason: reasons.join(", ") });
  }
}

// Services up to 3 hops above `seeds` not already shown and with no active incident.
export async function atRisk(ctx: Ctx, seeds: string[], layer: number): Promise<void> {
  if (!seeds.length) return;
  const up = await walkUp(ctx.sn, seeds, 3);
  const known = new Set([...ctx.impacted, ...ctx.exposed]);
  const ids = [...up.keys()].filter((id) => !known.has(id) && !ctx.g.has(id));
  const labelIds = [...up.values()].map((h) => h.via.at(-1) ?? h.from).filter((id) => !ctx.labels.has(id));
  const found = await fetchCmdb(ctx.sn, [...new Set([...ids, ...labelIds])]);
  for (const [id, e] of found) ctx.labels.set(id, labelOf(e.row, e.type));
  let candidates = ids.filter((id) => found.get(id)?.type === "service");
  if (!candidates.length) return;

  const busy = new Set<string>();
  for (const field of ["business_service", "cmdb_ci"]) {
    const rows = await ctx.sn.list("incident", `active=true^${field}IN${candidates.join(",")}`, { fields: [field], limit: 1000 });
    for (const r of rows) busy.add(val(r, field));
  }
  candidates = candidates.filter((id) => !busy.has(id));

  const ranked = candidates
    .map((id) => {
      const entry = found.get(id)!;
      const hit = up.get(id)!;
      return { id, entry, hit, score: riskScore(hit.paths, val(entry.row, "busines_criticality")) };
    })
    .sort((a, b) => b.score - a.score || labelOf(a.entry.row, "service").localeCompare(labelOf(b.entry.row, "service")));
  const added = ranked.filter(({ id, entry, score }) => cmdbNode(ctx, id, entry, layer, "at_risk", score));
  for (const { id, hit } of added) { // edges after all nodes so a shown intermediate service is always found
    const path = [hit.from, ...hit.via]; // origin -> ... -> immediate dependency of this service
    let shown = path.length - 1;
    while (shown >= 0 && !ctx.g.has(path[shown]!)) shown--;
    const skipped = shown < 0 ? 0 : path.length - 1 - shown;
    const label = ctx.labels.get(path[path.length - 1]!) ?? path[path.length - 1]!;
    ctx.g.addEdge({
      source: shown < 0 ? ctx.root : path[shown]!,
      target: id,
      kind: "depends_on",
      reason: `depends on ${label}${skipped ? ` (via ${skipped} hop${skipped === 1 ? "" : "s"})` : ""}`,
    });
  }
}

export async function incidentGraph(sn: SNClient, incident: Row, opts: TraverseOptions): Promise<ImpactGraph> {
  const rootId = val(incident, "sys_id");
  const ctx = newCtx(sn, rootId);
  const names = ["Incident", "Where it hurts", "Cause", "Change reach", "Similar incidents", "At risk"];
  names.forEach((name, i) => ctx.g.defineLayer(i + 1, name));
  taskNode(ctx, "incident", incident, 1);

  await wave(ctx, 2, () => whereItHurts(ctx, incident, 2));
  await wave(ctx, 3, async () => {
    await cause(ctx, incident, 3);
  });
  await wave(ctx, 4, async () => {
    if (ctx.causing) await changeReach(ctx, ctx.causing, 4, "exposed");
  });
  await wave(ctx, 5, () =>
    similarIncidents(
      ctx,
      {
        rootId,
        ciIds: [val(incident, "cmdb_ci")].filter(Boolean),
        serviceIds: [...ctx.impacted],
        category: val(incident, "category"),
        text: disp(incident, "short_description"),
        since: sinceString(opts.now ?? new Date(), opts.days),
      },
      5,
    ),
  );
  await wave(ctx, 6, () => atRisk(ctx, [...new Set([...ctx.impacted, ...ctx.exposed, ...ctx.cis])], 6));

  const draft = ctx.g.build("");
  return { ...draft, summary: summarize(draft) };
}

// Wave 3 (change): incidents this change caused or was raised to fix, and their problems (one batched read).
async function caused(ctx: Ctx, changeId: string, layer: number): Promise<{ rows: Row[]; causedCount: number }> {
  const opts = { fields: [...COLUMNS.incident, "sys_id", "problem_id"], limit: 50, displayValue: "all" as const };
  const out: Row[] = [];
  const causedIds = new Set<string>();
  for (const [field, kind] of [["caused_by", "caused_by"], ["rfc", "remediation"]] as const) {
    for (const row of await ctx.sn.list("incident", `${field}=${changeId}`, opts)) {
      const id = val(row, "sys_id");
      if (kind === "caused_by") causedIds.add(id);
      taskNode(ctx, "incident", row, layer);
      ctx.g.addEdge({ source: changeId, target: id, kind, ...(kind === "remediation" ? { reason: "raised to fix" } : {}) });
      if (!out.some((r) => val(r, "sys_id") === id)) out.push(row);
    }
  }
  const pids = [...new Set(out.map((r) => val(r, "problem_id")).filter(Boolean))];
  if (pids.length) {
    const probs = await ctx.sn.list(TABLE.problem, `sys_idIN${pids.join(",")}`, { fields: [...COLUMNS.problem, "sys_id"], limit: 1000, displayValue: "all" });
    const byId = new Map(probs.map((r) => [val(r, "sys_id"), r]));
    const notes: string[] = [];
    for (const pid of pids) {
      const prob = byId.get(pid);
      if (!prob) restrict(ctx, layer, "problem_id", notes);
      else taskNode(ctx, "problem", prob, layer);
    }
    for (const inc of out) if (byId.has(val(inc, "problem_id"))) ctx.g.addEdge({ source: val(inc, "sys_id"), target: val(inc, "problem_id"), kind: "problem" });
  }
  return { rows: out, causedCount: causedIds.size };
}

// Wave 4 (change): CIs and services of the caused incidents that are not already shown.
async function incidentReach(
  ctx: Ctx,
  incidents: Row[],
  layer: number,
): Promise<void> {
  const ids = [
    ...new Set(
      incidents
        .flatMap((r) => [val(r, "cmdb_ci"), val(r, "business_service")])
        .filter(Boolean),
    ),
  ];
  const found = await fetchCmdb(ctx.sn, ids);
  const notes: string[] = [];
  for (const inc of incidents) {
    const from = val(inc, "sys_id");
    for (const [field, kind, reason] of [
      ["cmdb_ci", "affects_ci", undefined],
      ["business_service", "in_service", "business service"],
    ] as const) {
      const id = val(inc, field);
      if (!id) continue;
      const entry = found.get(id);
      if (!entry) {
        restrict(ctx, layer, field, notes);
        continue;
      }
      if (!ctx.g.has(id)) {
        const isNewService =
          entry.type === "service" &&
          !ctx.impacted.has(id) &&
          !ctx.exposed.has(id);
        if (isNewService) ctx.impacted.add(id);
        cmdbNode(ctx, id, entry, layer, isNewService ? "impacted" : undefined);
      }
      ctx.g.addEdge({
        source: from,
        target: id,
        kind,
        ...(reason ? { reason } : {}),
      });
    }
  }
}

// Wave 4 (change): CIs and services that depend on the change's CIs (up to 2 hops up
// cmdb_rel_ci) and their active incidents in the window. Never treated as caused: each incident
// is "via dependency", scored 2 at one hop and 1 at two. Records the change already touches
// directly (its CIs and their 1-hop services) are left to the similar-incidents wave.
export const DEPENDENCY_HOPS = 2;
async function dependencyReach(
  ctx: Ctx,
  start: string[],
  touched: Set<string>,
  since: string,
  exclude: Set<string>,
  layer: number,
  shown: Set<string>,
): Promise<number> {
  if (!start.length) return 0;
  const up = await walkUp(ctx.sn, start, DEPENDENCY_HOPS);
  const reached = [...up.keys()].filter((id) => !touched.has(id));
  if (!reached.length) return 0;
  const found = await fetchCmdb(ctx.sn, [...new Set([...reached, ...[...up.values()].flatMap((h) => h.via)])]);
  for (const [id, e] of found) if (!ctx.labels.has(id)) ctx.labels.set(id, labelOf(e.row, e.type));
  for (const id of start) if (!ctx.labels.has(id)) ctx.labels.set(id, id);
  const services = reached.filter((id) => found.get(id)?.type === "service");

  const opts = { fields: [...COLUMNS.incident, "sys_id", "cmdb_ci", "business_service"], limit: 200, displayValue: "all" as const };
  const tail = `^active=true^opened_at>=${since}^ORDERBYDESCopened_at`;
  const hits = new Map<string, { row: Row; on: string; field: "cmdb_ci" | "business_service" }>();
  for (const [field, ids] of [["cmdb_ci", reached], ["business_service", services]] as const) {
    if (!ids.length) continue;
    for (const row of await ctx.sn.list("incident", `${field}IN${ids.join(",")}${tail}`, opts)) {
      const id = val(row, "sys_id");
      if (exclude.has(id) || ctx.g.has(id)) continue;
      const on = val(row, field);
      const prev = hits.get(id);
      if (!prev || up.get(on)!.depth < up.get(prev.on)!.depth) hits.set(id, { row, on, field });
    }
  }
  const ranked = [...hits.entries()]
    .map(([id, h]) => ({ id, ...h, hop: up.get(h.on)!.depth }))
    .sort((a, b) => a.hop - b.hop || val(b.row, "opened_at").localeCompare(val(a.row, "opened_at")));

  const reasonFor = (target: string) => {
    const hit = up.get(target)!;
    const path = [hit.from, ...hit.via];
    const dep = ctx.labels.get(path[path.length - 1]!) ?? path[path.length - 1]!;
    return `depends on ${dep}${hit.depth > 1 ? ` via ${hit.depth} hops` : ""}`;
  };
  // Shows the chain change CI -> ... -> `id`, one depends_on edge per hop.
  const showPath = (id: string) => {
    const hit = up.get(id)!;
    const chain = [hit.from, ...hit.via, id];
    for (let i = 1; i < chain.length; i++) {
      const cur = chain[i]!;
      if (!ctx.g.has(cur)) {
        const entry = found.get(cur);
        if (!entry) return;
        const isService = entry.type === "service" && !ctx.impacted.has(cur);
        if (isService) ctx.exposed.add(cur);
        if (!cmdbNode(ctx, cur, entry, layer, isService ? "exposed" : undefined)) return;
      }
      const prev = chain[i - 1]!;
      ctx.g.addEdge({ source: prev, target: cur, kind: "depends_on", reason: `depends on ${ctx.labels.get(prev) ?? prev}` });
    }
  };
  for (const { id, row, on, field, hop } of ranked) {
    showPath(on);
    if (!ctx.g.has(on)) continue;
    if (!taskNode(ctx, "incident", row, layer, { score: Math.max(1, MATCH_WEIGHT.same_ci - hop) })) continue;
    shown.add(id);
    ctx.g.addEdge({ source: id, target: on, kind: field === "cmdb_ci" ? "affects_ci" : "in_service", reason: reasonFor(on) });
  }
  return hits.size;
}

export async function changeGraph(
  sn: SNClient,
  change: Row,
  opts: TraverseOptions,
): Promise<ImpactGraph> {
  const rootId = val(change, "sys_id");
  const ctx = newCtx(sn, rootId);
  const names = [
    "Change",
    "What it touches",
    "What it caused",
    "Downstream",
    "Similar incidents",
    "At risk",
  ];
  names.forEach((name, i) => ctx.g.defineLayer(i + 1, name));
  taskNode(ctx, "change", change, 1);

  await wave(ctx, 2, () => changeReach(ctx, change, 2, "impacted"));
  const touchedCis = [...ctx.cis];
  const touchedServices = [...ctx.impacted];
  let incidents: Row[] = [];
  let causedCount = 0;
  await wave(ctx, 3, async () => {
    ({ rows: incidents, causedCount } = await caused(ctx, rootId, 3));
  });
  const since = sinceString(opts.now ?? new Date(), opts.days);
  let downstream = 0;
  const downstreamIds = new Set<string>();
  await wave(ctx, 4, async () => {
    await incidentReach(ctx, incidents, 4);
    downstream = await dependencyReach(
      ctx,
      touchedCis,
      new Set([...touchedCis, ...touchedServices]),
      since,
      new Set(incidents.map((r) => val(r, "sys_id"))),
      4,
      downstreamIds,
    );
  });
  await wave(ctx, 5, () =>
    similarIncidents(
      ctx,
      {
        rootId,
        ciIds: touchedCis,
        serviceIds: touchedServices,
        category: "",
        text: "",
        since,
        exclude: new Set([...incidents.map((r) => val(r, "sys_id")), ...downstreamIds]),
      },
      5,
    ),
  );
  await wave(ctx, 6, () =>
    atRisk(ctx, [...new Set([...ctx.impacted, ...ctx.exposed, ...ctx.cis])], 6),
  );

  const draft = { ...ctx.g.build(""), counts: { caused: causedCount, impacted: ctx.impacted.size, downstream } };
  return { ...draft, summary: summarize(draft) };
}
