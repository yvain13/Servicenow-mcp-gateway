// Curated columns per concept and helpers for Table API rows fetched with
// sysparm_display_value=all (each field is { value, display_value }).

export type Row = Record<string, any>;
export type Concept = "incident" | "change" | "problem" | "ci" | "service";

export const TABLE: Record<Concept, string> = {
  incident: "incident",
  change: "change_request",
  problem: "problem",
  ci: "cmdb_ci",
  service: "cmdb_ci_service",
};

export const COLUMNS: Record<Concept, string[]> = {
  incident: ["number", "short_description", "state", "priority", "opened_at", "assignment_group", "cmdb_ci", "business_service"],
  change: ["number", "short_description", "state", "type", "risk", "start_date", "end_date", "assignment_group"],
  problem: ["number", "short_description", "state", "priority", "opened_at"],
  ci: ["name", "sys_class_name", "operational_status", "environment", "support_group"],
  service: ["name", "operational_status", "busines_criticality", "owned_by"],
};

function cell(row: Row, field: string): any {
  return row?.[field];
}

export function val(row: Row, field: string): string {
  const c = cell(row, field);
  if (c === undefined || c === null) return "";
  if (typeof c === "object") return String(c.value ?? "");
  return String(c);
}

export function disp(row: Row, field: string): string {
  const c = cell(row, field);
  if (c === undefined || c === null) return "";
  if (typeof c === "object") {
    const d = c.display_value;
    return d !== undefined && d !== null && d !== "" ? String(d) : String(c.value ?? "");
  }
  return String(c);
}

export function toFields(row: Row, concept: Concept): Record<string, string> {
  const out: Record<string, string> = {};
  for (const col of COLUMNS[concept]) out[col] = disp(row, col);
  return out;
}

export function recordUrl(instanceUrl: string, table: string, sysId: string): string {
  return `${instanceUrl}/${table}.do?sys_id=${sysId}`;
}

export function labelOf(row: Row, concept: Concept): string {
  return disp(row, concept === "ci" || concept === "service" ? "name" : "number");
}
