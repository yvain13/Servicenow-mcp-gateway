// Impact graph: traces an incident's or change's impact through cause, services, similar
// incidents and CMDB dependencies. Read-only.
import type { SNClient } from "../sn-client.js";
import { COLUMNS, TABLE, recordUrl, toFields, type Concept, type Row } from "./impact/columns.js";
import { changeGraph, incidentGraph } from "./impact/traverse.js";
import { errorResult } from "./types.js";
import type { HandlerRegistry } from "./types.js";
import { isSysId } from "./util.js";

const INCIDENT_EXTRA = ["sys_id", "caused_by", "problem_id", "rfc", "category"];
const CHANGE_EXTRA = ["sys_id", "cmdb_ci"];

async function fetchRow(sn: SNClient, type: "incident" | "change", query: string): Promise<Row | null> {
  const fields = type === "incident" ? [...COLUMNS.incident, ...INCIDENT_EXTRA] : [...COLUMNS.change, ...CHANGE_EXTRA];
  const rows = await sn.list(TABLE[type], query, { fields, limit: 1, displayValue: "all" });
  return rows[0] ?? null;
}

async function getRow(sn: SNClient, type: "incident" | "change", id: string): Promise<Row | null> {
  const fields = type === "incident" ? [...COLUMNS.incident, ...INCIDENT_EXTRA] : [...COLUMNS.change, ...CHANGE_EXTRA];
  return sn.get(TABLE[type], id, { fields, displayValue: "all" });
}

export async function resolveRecord(
  sn: SNClient,
  record: string,
): Promise<{ type: "incident" | "change"; row: Row } | null> {
  const key = String(record ?? "").trim().toUpperCase();
  if (/^INC[0-9A-Z]+$/.test(key)) {
    const row = await fetchRow(sn, "incident", `number=${key}`);
    return row ? { type: "incident", row } : null;
  }
  if (/^CHG[0-9A-Z]+$/.test(key)) {
    const row = await fetchRow(sn, "change", `number=${key}`);
    return row ? { type: "change", row } : null;
  }
  const id = key.toLowerCase();
  if (isSysId(id)) {
    const inc = await getRow(sn, "incident", id);
    if (inc) return { type: "incident", row: inc };
    const chg = await getRow(sn, "change", id);
    if (chg) return { type: "change", row: chg };
  }
  return null;
}

const CONCEPTS = new Set<string>(["incident", "change", "problem", "ci", "service"]);

export const impactHandlers: HandlerRegistry = {
  "impact.graph": {
    async fn(args, ctx) {
      const record = String(args["record"] ?? "");
      const n = Number(args["days"]);
      const days = Number.isFinite(n) && args["days"] !== undefined && args["days"] !== "" ? Math.min(365, Math.max(1, Math.round(n))) : 30;
      const found = await resolveRecord(ctx.sn, record);
      if (!found) return errorResult("not_found", `No incident or change found for "${record}".`);
      const graph =
        found.type === "incident"
          ? await incidentGraph(ctx.sn, found.row, { days })
          : await changeGraph(ctx.sn, found.row, { days });
      return { text: graph.summary, structured: graph as unknown as Record<string, unknown> };
    },
  },
  "impact.details": {
    async fn(args, ctx) {
      const id = String(args["id"] ?? "");
      const type = String(args["type"] ?? "");
      if (!CONCEPTS.has(type) || !isSysId(id)) return errorResult("not_found", `No ${type || "record"} found for "${id}".`);
      const concept = type as Concept;
      const row = await ctx.sn.get(TABLE[concept], id, { fields: COLUMNS[concept], displayValue: "all" });
      if (!row) return errorResult("not_found", `No ${concept} found for "${id}".`);
      const fields = toFields(row as Row, concept);
      const url = recordUrl(ctx.sn.instanceUrl, TABLE[concept], id);
      const text = Object.entries(fields)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n");
      return { text, structured: { fields, url } };
    },
  },
};
