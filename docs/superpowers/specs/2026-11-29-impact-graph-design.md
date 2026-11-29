# Impact Graph: design

Date: 2026-11-29. Status: reviewed, awaiting approval.

## Intent

Show what a ServiceNow knowledge graph looks like inside Claude Desktop, ready-made and with no setup. When a user asks "what's the impact of INC0101?", a live, animated graph builds itself in the chat. It traces the incident to the change that caused it and the services that went down, shows what else that change touches, lists similar incidents, and flags services that are at risk next.

This is a showcase. It should make people say "this is what a knowledge graph over ServiceNow could be", using only a Personal Developer Instance (PDI): no Now Assist, no ServiceNow Knowledge Graph plugin, no database.

## Goals

- One new MCP server in the gateway with one MCP App (in-chat UI) that renders an interactive graph.
- The graph appears automatically when the user asks about the impact of an incident (primary) or a change (secondary entry point).
- Concepts (incident, change, problem, CI, service) are nodes; ServiceNow references and CMDB relationships are edges.
- Every node shows only a short, curated set of columns. The hundreds of other columns are never shown.
- The graph is dynamic: nodes arrive in waves and settle with an animated force layout; users can drag, zoom, pan, click and toggle layers.
- A text summary comes with every result, so Claude can explain the chain and clients without MCP Apps still get an answer.

## Non-goals

- A general "build your own knowledge graph" feature, a schema browser, or anything driven by `sys_dictionary`. The concepts and edges are fixed and curated.
- Any persistent storage or database. Everything is fetched live per request.
- Machine-learning prediction. "At risk" is a transparent dependency-based estimate.
- Creating or seeding demo data. The user will create it (or seed it later through the existing MCP servers).
- Write operations of any kind. The server is read-only.
- HR or other domains, for now.

## Anti-goals (failure even if it technically works)

- A static picture (plain SVG/Mermaid). The user explicitly rejected that.
- A cluttered hairball: unbounded layers, every column, unlabeled edges.
- Calling the at-risk layer a "prediction" without saying how it is derived. It must stay believable in a demo.
- Requiring configuration before the first graph appears.

## Constraints

- Runs against a PDI with basic Table API access. Must not need the admin role (no `sys_dictionary` / `sys_db_object` reads).
- Node 20+, TypeScript, existing gateway patterns. No new runtime services.
- MCP Apps are served from `resources/read` as one self-contained HTML file (built with `vite-plugin-singlefile`), so the graph library must be bundled: no CDN.
- Respects the server's identity mode: with OAuth "user" identity, ServiceNow ACLs decide what the user can see.
- PDI demo data is sparse (for example `incident.caused_by` is usually empty). The graph must render cleanly when layers are empty, saying so rather than looking broken.

## Approaches considered

1. **Fixed left-to-right SVG layout.** Clearest story and no dependency, but static. Rejected by the user: they want a dynamic graph.
2. **Graph library with animated force layout (chosen).** Cytoscape.js with the `fcose` layout extension, both MIT-licensed, bundled into the app. Supports staged reveal, drag/zoom/pan, styling per concept, and animation. Larger bundle (roughly 400–500 KB minified), acceptable for a single-file app.
3. **Mermaid text diagram.** Works in any client, but static and not a showcase. Rejected; the text summary covers non-app clients instead.

Alternatives within approach 2 that were not chosen: vis-network (livelier physics, but heavier and less control over styling) and Sigma.js + graphology (WebGL, built for very large graphs; overkill for a capped graph of tens of nodes).

## Design

### Server

A new seed server in `data/store.seed.json`, added with `addedIn: "0.3.0"` so existing installs pick it up through `mergeNewSeeds` (same mechanism as `service-catalog`):

- name `impact-graph`, port `7840` (free in the seed), `appsEnabled: true`, `identity: "service"` (user can switch to OAuth as with other servers).
- one app: `ui://impact-graph/impact-graph`, bundle `apps/impact-graph/dist/index.html`.

### Tools (handlers in `src/handlers/impact.ts`, registered in `src/handlers/index.ts`)

| Tool | Handler | Visibility | Purpose |
|------|---------|-----------|---------|
| `impact_graph` | `impact.graph` | model + app, `ui.resourceUri` set | Main entry. Input: `record` (INC/CHG number or sys_id), optional `layers` to include, optional `days` for similar incidents (default 30). Returns the whole graph plus a text summary. |
| `impact_node_details` | `impact.details` | app only | Curated columns for one node when the user clicks it (keeps the main payload light). |
| `impact_expand` | `impact.expand` | app only | Optional "expand this node" action: one more hop from a CI or service. Builder may defer this to a later iteration. |

The `impact_graph` description must make Claude call it for phrasings like "impact of this incident", "what did this change break", "blast radius", "which services are affected".

### Definitions (decided after review)

- **Service:** any record in the `cmdb_ci_service` class family (includes `cmdb_ci_service_auto`, `service_offering` and other subclasses). Membership is decided by querying the `cmdb_ci_service` table with `sys_idIN<ids>` (a parent-table query returns subclass rows), never by reading `sys_db_object`. Node type for any CMDB record comes from this check: in the family → `service`, otherwise → `ci`. Note `incident.cmdb_ci` can itself be a service.
- **Dependency walk:** `cmdb_rel_ci` rows where `child` is the known CI, walking to `parent` (the parent is the dependent), restricted to relationship types `Depends on::Used by`, `Runs on::Runs` and `Contains::Contained by` (resolved by name from `cmdb_rel_type` once and cached in memory). Service membership from `svc_ci_assoc` (`ci_id` → `service_id`) is also used when that table is readable; if it is not, it is skipped silently.
- **Impacted service:** the incident's `business_service` itself, the `cmdb_ci` itself if it is a service, and services within **1 hop** of the `cmdb_ci` (direct membership or one dependency step). Services that depend on the business service are **at-risk**, not impacted. Header counts impacted services as "impacted" (not "down"). A service gets an extra "down" badge only when `operational_status` is `2` (Non-Operational) or `3` (Repair in progress); other non-`1` values (Ready, Pipeline, DR standby, ...) are not down. Impacted is the main styling.
- **Exposed service:** a service reached only through the causing change's CIs (wave 4), not from the incident. Styled distinctly from impacted ("also touched by CHG…").
- **At-risk service:** a service reached by walking **2 to 3 more hops** of the dependency walk beyond the impacted and exposed sets, that is not already in either set and has no open incident. This keeps wave 2 shallow so the at-risk layer is not swallowed by it.
- **Restricted vs. empty:** the Table API hides rows the caller cannot read rather than failing. When a reference field has a value but the referenced record cannot be fetched, that layer is marked `restricted` ("you may not have access to the causing change") instead of empty.

### Traversal (incident entry point)

All reads use the Table API through the existing `SNClient`, with `sysparm_fields` limited to the curated columns plus keys, `sysparm_display_value=all` for labels, and batched `IN` queries rather than one call per record.

Waves (each wave is a layer in the output, in this order):

1. **Root:** the incident.
2. **Where it hurts:** `incident.cmdb_ci` → CI (or service, per the class check); `incident.business_service` → service; the CI's impacted services (1 hop, per Definitions).
3. **Cause:** `incident.caused_by` → change (edge `caused_by`); `incident.problem_id` → problem (edge `problem`). If `incident.rfc` is set, it is shown as the change raised **to fix** the incident (edge `remediation`), never as a cause.
4. **Change reach:** for the causing change: `change_request.cmdb_ci` plus `task_ci` rows where `task = change` (`ci_item`) → CIs; then their services (1 hop) → exposed services.
5. **Similar incidents:** other incidents (excluding root) opened in the last `days` days that share the CI or the service, or share the category and have overlapping significant words in `short_description` (simple keyword match, stop-words removed). Each edge records why it matched: `same_ci`, `same_service`, `similar_text`. Ordered by match strength, then recency.
6. **At risk:** per Definitions. Score = number of distinct dependency paths + weight from `busines_criticality` (sic, the ServiceNow field name on `cmdb_ci_service`). Shown with the reason ("depends on mail-srv-01").

### Traversal (change entry point)

1. **Root:** the change.
2. **What it touches:** `change_request.cmdb_ci` plus `task_ci` CIs, and their services (1 hop) → impacted services.
3. **What it caused:** incidents where `caused_by = change` (edge `caused_by`), plus incidents where `rfc = change` (edge `remediation`, "change raised to fix"), and the problems of those incidents.
4. **Downstream:** the CIs and services of those incidents not already shown, plus a dependency walk (added after the PDI test, 29 Nov 2026): CIs and services that depend on the change's CIs (`cmdb_ci` and `task_ci`), up to **2 hops** up `cmdb_rel_ci` / `svc_ci_assoc`, and their **active** incidents opened inside the `days` window. These are "via dependency", never "caused": score 2 at one hop, 1 at two, with the reason ("depends on SAP ORA01 via 2 hops"). The path CIs are drawn with `depends_on` edges; dependent services with such incidents are exposed. Records the change touches directly (its CIs and their 1-hop services) stay in Similar incidents. The headline adds "N incidents via dependency" when there are any.
5. **Similar incidents:** open or recent incidents on the change's CIs or services that are not linked to it (possible unrecorded impact), edge `same_ci` / `same_service`.
6. **At risk:** per Definitions, starting from the impacted set.

Caps: max 15 nodes per layer, about 80 nodes total; overflow returned as a count and shown as a "+N more" node. Every layer may be empty or restricted; the result says which.

### Curated columns

| Concept | Columns shown |
|---------|---------------|
| Incident | number, short_description, state, priority, opened_at, assignment_group, cmdb_ci, business_service |
| Change | number, short_description, state, type, risk, start_date, end_date, assignment_group |
| Problem | number, short_description, state, priority, opened_at |
| CI | name, sys_class_name, operational_status, environment, support_group |
| Service | name, operational_status, busines_criticality, owned_by |

Every node also carries a link to the record in ServiceNow (`<instance>/<table>.do?sys_id=…`, same helper style as `change.ts`).

### Result shape

```ts
interface ImpactGraph {
  root: string;                       // node id
  nodes: { id: string; type: "incident"|"change"|"problem"|"ci"|"service"|"more";
           label: string; layer: number; status?: string;
           impact?: "impacted"|"exposed"|"at_risk"; down?: boolean;   // services only
           score?: number; fields: Record<string, string>; url?: string }[];
  edges: { source: string; target: string; kind: "caused_by"|"remediation"|"problem"|"affects_ci"
           |"in_service"|"depends_on"|"change_ci"|"similar"; reason?: string }[];
  layers: { n: number; name: string; count: number; overflow: number;
            status: "ok"|"empty"|"restricted"|"error"; note?: string }[];
  summary: string;                    // also returned as the tool's text content
}
```

### App (`apps/impact-graph/`)

- Built like the other apps (index.html + main.ts + style.css, single-file bundle), using `apps/_shared/shell` for header, loading and error states.
- Cytoscape.js + `cytoscape-fcose`, bundled.
- **Staged reveal:** on result, add layer 1, run layout, then each later layer after a short delay (about 400 ms), with fade-in and incremental animated layout so existing nodes ease into place.
- **Styling by concept:** distinct shape and colour per type; root emphasised; impacted services red, exposed services orange, at-risk services amber with dashed border and gentle pulse; a "down" badge on services whose `operational_status` is non-operational; remediation edges styled as "fix" (not cause); similar-incident edges dotted and labeled with the reason.
- **Interaction:** drag, zoom, pan, fit-to-view button; click a node to open a side panel with its curated columns (from the payload or `impact_node_details`) and an "Open in ServiceNow" button via the host's open-link API; hover highlights the node's neighbourhood; legend doubles as layer toggles.
- Header line: "INC0101: caused by CHG0030 · 3 services impacted · 4 similar incidents · 2 services at risk".
- Respects light and dark host themes.
- Empty layers render as a quiet note in the legend ("no causing change recorded"), never as errors.

### Errors

- Unknown record: error result with a clear message; the app shows it in the shell's error state.
- Partial failures (one query errors, for example a table that is not installed such as `svc_ci_assoc`): return the graph with that layer's status `error` and the reason, rather than failing the whole call.
- ACL-hidden data: see "Restricted vs. empty" in Definitions.

## Calls made after review (check these)

- At-risk is 2–3 hops beyond a shallow (1-hop) impacted set, so the demo's headline layer is not empty on a typical CMDB.
- "Impacted" replaces "down" in the header; "down" is only a badge from `operational_status`.
- Only three `cmdb_rel_ci` types are followed; `svc_ci_assoc` is used when present.
- `incident.rfc` is a remediation edge, not a cause.
- Service detection uses a `cmdb_ci_service` membership query, no `sys_db_object`.
- Restricted layers are detected from set-but-unreadable references.

## Builder notes from review

- `test/fake-sn.ts` does not yet handle `^OR` or dot-walked fields; extend it or avoid them.
- An array `layers` input must be declared via `tool.inputSchema` (as `open_catalog_item` does with `values`), since `buildInputSchema` only emits scalar `type`s.

## Left to the builder

- Exact colours, shapes, animation timings and panel layout, within the shell's visual style.
- Stop-word list and threshold for `similar_text`.
- Whether `impact_expand` ships in the first iteration.
- Exact at-risk weighting for business criticality values.
- Tests: follow the existing pattern (`test/fake-sn.ts` + vitest) for the traversal and caps; the app is checked by building it and loading it in the e2e host.
