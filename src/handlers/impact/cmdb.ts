// CMDB helpers for the impact graph: relationship types, service detection and
// an upward (child -> parent) dependency walk. Read-only.
import type { SNClient } from "../../sn-client.js";
import { COLUMNS, TABLE, val, type Row } from "./columns.js";

export const REL_TYPE_NAMES = ["Depends on::Used by", "Runs on::Runs", "Contains::Contained by"];

const relTypeCache = new Map<string, string[]>();

export function clearCmdbCache(): void {
  relTypeCache.clear();
}

export async function relTypeIds(sn: SNClient): Promise<string[]> {
  const hit = relTypeCache.get(sn.instanceUrl);
  if (hit) return hit;
  const rows = await sn.list("cmdb_rel_type", `nameIN${REL_TYPE_NAMES.join(",")}`, { fields: ["sys_id", "name"], limit: 100 });
  const ids = rows.map((r) => val(r, "sys_id")).filter(Boolean);
  if (ids.length) relTypeCache.set(sn.instanceUrl, ids);
  return ids;
}

export async function fetchCmdb(sn: SNClient, ids: string[]): Promise<Map<string, { type: "ci" | "service"; row: Row }>> {
  const out = new Map<string, { type: "ci" | "service"; row: Row }>();
  if (!ids.length) return out;
  const services = await sn.list(TABLE.service, `sys_idIN${ids.join(",")}`, {
    fields: [...COLUMNS.service, "sys_id"],
    limit: 1000,
    displayValue: "all",
  });
  for (const row of services) out.set(val(row, "sys_id"), { type: "service", row });
  const rest = ids.filter((id) => !out.has(id));
  if (rest.length) {
    const cis = await sn.list(TABLE.ci, `sys_idIN${rest.join(",")}`, {
      fields: [...COLUMNS.ci, "sys_id"],
      limit: 1000,
      displayValue: "all",
    });
    for (const row of cis) out.set(val(row, "sys_id"), { type: "ci", row });
  }
  return out;
}

export async function parentsOf(
  sn: SNClient,
  ids: string[],
): Promise<{ child: string; parent: string; via: "rel" | "assoc" }[]> {
  const out: { child: string; parent: string; via: "rel" | "assoc" }[] = [];
  if (!ids.length) return out;
  const typeIds = await relTypeIds(sn);
  if (typeIds.length) {
    const rels = await sn.list("cmdb_rel_ci", `childIN${ids.join(",")}^typeIN${typeIds.join(",")}`, {
      fields: ["child", "parent"],
      limit: 1000,
    });
    for (const r of rels) {
      const child = val(r, "child");
      const parent = val(r, "parent");
      if (child && parent) out.push({ child, parent, via: "rel" });
    }
  }
  try {
    const assoc = await sn.list("svc_ci_assoc", `ci_idIN${ids.join(",")}`, { fields: ["ci_id", "service_id"], limit: 1000 });
    for (const r of assoc) {
      const child = val(r, "ci_id");
      const parent = val(r, "service_id");
      if (child && parent) out.push({ child, parent, via: "assoc" });
    }
  } catch {
    // svc_ci_assoc may be absent or restricted; relationships alone are enough.
  }
  return out;
}

export async function walkUp(
  sn: SNClient,
  start: string[],
  maxHops: number,
): Promise<Map<string, { depth: number; from: string; via: string[]; paths: number }>> {
  const startSet = new Set(start);
  const found = new Map<string, { depth: number; from: string; via: string[]; paths: number }>();
  const arrivals = new Set<string>();
  const visited = new Set(start);
  let frontier = new Map<string, { from: string; via: string[] }>(start.map((s) => [s, { from: s, via: [] }]));

  for (let depth = 1; depth <= maxHops && frontier.size; depth++) {
    const edges = await parentsOf(sn, [...frontier.keys()]);
    const next = new Map<string, { from: string; via: string[] }>();
    for (const { child, parent } of edges) {
      if (startSet.has(parent)) continue;
      const origin = frontier.get(child);
      if (!origin) continue;
      const key = `${origin.from}|${parent}`;
      const seen = found.get(parent);
      if (seen) {
        if (!arrivals.has(key)) {
          arrivals.add(key);
          seen.paths++;
        }
        continue;
      }
      arrivals.add(key);
      found.set(parent, { depth, from: origin.from, via: child === origin.from ? [] : [...origin.via, child], paths: 1 });
      if (!visited.has(parent)) {
        visited.add(parent);
        next.set(parent, { from: origin.from, via: child === origin.from ? [] : [...origin.via, child] });
      }
    }
    frontier = next;
  }
  return found;
}
