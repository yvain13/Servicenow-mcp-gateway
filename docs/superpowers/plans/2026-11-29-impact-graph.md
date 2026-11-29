# Impact Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new `impact-graph` MCP server whose `impact_graph` tool traces an incident (or change) to its cause, impacted services, similar incidents and at-risk services, and renders it as a live, animated Cytoscape graph in the chat.

**Architecture:** A read-only, code-backed handler walks fixed ServiceNow references and `cmdb_rel_ci` with batched Table API calls and returns an `ImpactGraph` JSON (nodes, edges, layers, summary). A single-file MCP App bundles Cytoscape.js + fcose and reveals the graph layer by layer. No database; one in-memory cache for relationship-type ids.

**Tech Stack:** TypeScript, Node 20, Express/MCP SDK (existing), vitest + `test/fake-sn.ts`, Vite single-file apps, cytoscape + cytoscape-fcose.

**Spec:** `docs/superpowers/specs/2026-11-29-impact-graph-design.md`

## Global Constraints

- Read-only: no handler in this feature writes to ServiceNow (`write` is never set).
- Never read `sys_dictionary` or `sys_db_object`. Service detection = `cmdb_ci_service` query with `sys_idIN`.
- Follow only `cmdb_rel_ci` types named `Depends on::Used by`, `Runs on::Runs`, `Contains::Contained by`; walk from `child` (known) to `parent` (dependent).
- `svc_ci_assoc` (`ci_id` → `service_id`) is used when readable; any error from it is ignored.
- Caps: 15 nodes per layer, 80 nodes total; overflow becomes one `more` node per layer labelled `+N more`.
- `incident.rfc` is a `remediation` edge, never `caused_by`.
- Curated columns only (table below in Task 1); no other column reaches the app or the summary.
- The app is one self-contained HTML file: cytoscape and fcose are bundled, nothing is fetched at runtime.
- Server: name `impact-graph`, port `7840`, `addedIn: "0.3.0"`, app URI `ui://impact-graph/impact-graph`, bundle `apps/impact-graph/dist/index.html`.
- Work on a branch (e.g. `impact-graph`), not `main`.

## Review Focus

1. **Sparse PDI incident** (no CI, no service, no `caused_by`): returns a root-only graph with every other layer `empty`, no error, and a summary saying what is not recorded. Test in Task 4.
2. **Record lookup variants** (`inc0101` lowercase, a raw sys_id, an unknown number): case-insensitive numbers, sys_id tried on incident then change, unknown → `not_found` error result. Test in Task 6.
3. **Cycles in `cmdb_rel_ci`** (A depends on B, B depends on A): the walk terminates and each service appears once. Test in Task 2.
4. **Huge fan-out** (one CI used by 40 services): layer holds 15 nodes plus a `+25 more` node; total never exceeds 80. Test in Task 1 (builder) and Task 4 (traversal).
5. **Reference set but unreadable** (`caused_by` has a value, the change GET returns 404): layer 3 is `restricted`, not `empty`. Test in Task 4.

---

### Task 1: Graph types, curated columns and the capped builder

**Files:**
- Create: `src/handlers/impact/types.ts`, `src/handlers/impact/columns.ts`, `src/handlers/impact/graph.ts`
- Test: `test/impact-units.test.ts`

**Interfaces:**
- Produces (`types.ts`): exactly the `ImpactGraph` shape from the spec's "Result shape", exported as `NodeType`, `Impact`, `EdgeKind`, `LayerStatus`, `GraphNode`, `GraphEdge`, `GraphLayer`, `ImpactGraph`. Node `id` = the record's sys_id; overflow node id = `more:<layer>`.
- Produces (`columns.ts`):
  - `type Row = Record<string, any>` (a Table API row; with `display_value=all` each field is `{ value, display_value }`)
  - `type Concept = "incident" | "change" | "problem" | "ci" | "service"`
  - `TABLE: Record<Concept, string>` = incident→`incident`, change→`change_request`, problem→`problem`, ci→`cmdb_ci`, service→`cmdb_ci_service`
  - `COLUMNS: Record<Concept, string[]>`:
    - incident: `number, short_description, state, priority, opened_at, assignment_group, cmdb_ci, business_service`
    - change: `number, short_description, state, type, risk, start_date, end_date, assignment_group`
    - problem: `number, short_description, state, priority, opened_at`
    - ci: `name, sys_class_name, operational_status, environment, support_group`
    - service: `name, operational_status, busines_criticality, owned_by`
  - `val(row: Row, field: string): string` (the `value` of a `display_value=all` field, `""` if missing) and `disp(row: Row, field: string): string` (the `display_value`, falling back to value)
  - `toFields(row: Row, concept: Concept): Record<string, string>`: display values of exactly `COLUMNS[concept]`
  - `recordUrl(instanceUrl: string, table: string, sysId: string): string` = `${instanceUrl}/${table}.do?sys_id=${sysId}`
  - `labelOf(row: Row, concept: Concept): string`: `number` for incident/change/problem, `name` for ci/service
- Produces (`graph.ts`):
  - `CAPS = { perLayer: 15, total: 80 }`
  - `class GraphBuilder { constructor(root: string); defineLayer(n: number, name: string): void; has(id: string): boolean; addNode(node: GraphNode): boolean; addEdge(edge: GraphEdge): void; setStatus(n: number, status: LayerStatus, note?: string): void; count(n: number): number; build(summary: string): ImpactGraph }`
  - `addNode` returns `true` if added or already present (duplicates are ignored, first wins), `false` if capped (and increments that layer's overflow). `addEdge` drops edges whose ends are not both present and dedupes on `source|target|kind`. `build` appends one `more` node per layer with overflow > 0 and marks layers with 0 nodes and no explicit status as `empty`, others as `ok`.

- [ ] **Step 1: Write the failing tests** in `test/impact-units.test.ts`:
  - `caps a layer at 15 and adds a more node`: add 40 service nodes to layer 2 → `build("")` has 15 layer-2 service nodes, a node `{ id: "more:2", type: "more", label: "+25 more" }`, and `layers[1].overflow === 25`.
  - `never exceeds 80 nodes in total`: 6 layers × 15 nodes + extra → `nodes.filter(n => n.type !== "more").length === 80`.
  - `marks layers empty unless a status was set`: layer 3 with no nodes → `"empty"`; `setStatus(4, "restricted", "x")` with no nodes → stays `"restricted"` with `note: "x"`.
  - `dedupes edges and drops dangling ones`.
  - `toFields returns only curated columns`: a row with 30 fields in `display_value=all` form → keys equal `COLUMNS.incident`.
- [ ] **Step 2: Run** `npx vitest run test/impact-units.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the three files to the interfaces above.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(impact): graph types, curated columns and capped builder`.

---

### Task 2: CMDB helpers: relationship types, service detection, dependency walk

**Files:**
- Create: `src/handlers/impact/cmdb.ts`
- Test: `test/impact-cmdb.test.ts`

**Interfaces:**
- Consumes: `COLUMNS`, `TABLE`, `Row` from `columns.ts`.
- Produces:
  - `REL_TYPE_NAMES = ["Depends on::Used by", "Runs on::Runs", "Contains::Contained by"]`
  - `relTypeIds(sn: SNClient): Promise<string[]>`: `cmdb_rel_type` `nameIN…`, cached per `sn.instanceUrl` in a module `Map`; `clearCmdbCache(): void` for tests.
  - `fetchCmdb(sn: SNClient, ids: string[]): Promise<Map<string, { type: "ci" | "service"; row: Row }>>`: first `cmdb_ci_service` `sys_idIN` with `COLUMNS.service` (+`sys_id`, `display_value=all`) → those are services; the rest from `cmdb_ci` with `COLUMNS.ci`. Ids not returned by either are absent (used for "restricted").
  - `parentsOf(sn: SNClient, ids: string[]): Promise<{ child: string; parent: string; via: "rel" | "assoc" }[]>`: `cmdb_rel_ci` `childIN<ids>^typeIN<relTypeIds>` (fields `child,parent`) plus `svc_ci_assoc` `ci_idIN<ids>` (fields `ci_id,service_id`), the latter inside try/catch that ignores errors.
  - `walkUp(sn: SNClient, start: string[], maxHops: number): Promise<Map<string, { depth: number; from: string; via: string[]; paths: number }>>`: BFS from `start`; `from` = the start id it was first reached from; `via` = intermediate ids on the first path; `paths` = number of distinct (from, parent) arrivals; a visited set makes cycles terminate; start ids are never returned.

Note for the fake: there is no table inheritance. Tests insert a service row into **both** `cmdb_ci` and `cmdb_ci_service` with the same `sys_id`.

- [ ] **Step 1: Write the failing tests:**
  - `fetchCmdb classifies services by cmdb_ci_service membership`: a server CI and a service (in both tables) → map types `ci` and `service`; an unknown id is absent.
  - `parentsOf follows only the three relationship types`: rels of type `Depends on::Used by` and `Cluster of::Cluster` from the same child → only the first parent returned.
  - `parentsOf includes svc_ci_assoc and survives its absence`: with rows → included with `via: "assoc"`; with the fake made to 500 on `svc_ci_assoc` (add a one-line route override in the test via a table name the fake rejects, or make `matches` throw by an unsupported clause) → still returns the `cmdb_rel_ci` results.
  - `walkUp terminates on cycles`: A→B→A plus B→S (service) → returns B and S once each, depth of S is 2, `via` of S is `[B]`.
  - `walkUp counts distinct paths`: two start CIs both depending on S → `paths === 2`.
  - `relTypeIds is cached`: second call makes no new `cmdb_rel_type` request (`sn.calls`).
- [ ] **Step 2: Run** `npx vitest run test/impact-cmdb.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `cmdb.ts` to the interfaces.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(impact): CMDB relationship walk and service detection`.

---

### Task 3: Similar-incident text matching and at-risk scoring

**Files:**
- Create: `src/handlers/impact/similar.ts`
- Test: add to `test/impact-units.test.ts`

**Interfaces:**
- Produces:
  - `keywords(text: string): Set<string>`: lowercase, split on non-alphanumerics, drop words shorter than 3 and words in `STOP_WORDS` (builder picks the list; must include common English stop words and ServiceNow noise words `issue`, `problem`, `unable`, `error`, `please`).
  - `SIMILAR_TEXT_MIN = 2`; `textMatches(a: string, b: string): boolean` = shared keywords ≥ 2.
  - `MATCH_WEIGHT = { same_ci: 3, same_service: 2, similar_text: 1 }`
  - `criticalityWeight(value: string): number`: value starting `1` → 4, `2` → 3, `3` → 2, `4` → 1, otherwise 0 (ServiceNow values look like `"1 - most critical"`).
  - `riskScore(paths: number, criticality: string): number` = `paths + criticalityWeight(criticality)`.

- [ ] **Step 1: Write the failing tests:** `"Email server down in London"` vs `"London email outage"` → true; vs `"Printer jam"` → false; `criticalityWeight("1 - most critical") === 4`, `("") === 0`; `riskScore(2, "2 - somewhat critical") === 5`.
- [ ] **Step 2: Run** `npx vitest run test/impact-units.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `similar.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(impact): similar-incident matching and risk score`.

---

### Task 4: Incident traversal (waves 1–6) and summary

**Files:**
- Create: `src/handlers/impact/traverse.ts`, `src/handlers/impact/summary.ts`
- Test: `test/impact-traverse.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - `interface TraverseOptions { days: number; now?: Date }` (`now` for tests; default `new Date()`)
  - `incidentGraph(sn: SNClient, incident: Row, opts: TraverseOptions): Promise<ImpactGraph>`: `incident` is a row fetched with `COLUMNS.incident` + `sys_id, caused_by, problem_id, rfc, category`, `display_value=all`.
  - `summarize(g: ImpactGraph): string` in `summary.ts`.

Layers (n, name): 1 `Incident`, 2 `Where it hurts`, 3 `Cause`, 4 `Change reach`, 5 `Similar incidents`, 6 `At risk`. Wave rules are the spec's "Traversal (incident entry point)" and "Definitions"; the decisions the spec leaves open are pinned here:
- Impacted services (wave 2) = `business_service`, `cmdb_ci` itself if it is a service, and services in `walkUp(sn, [cmdb_ci], 1)`. Edges: incident→CI `affects_ci`; incident→`business_service` `in_service`; CI→service `in_service` (direct/assoc) with `reason` naming the CI.
- Wave 3: `caused_by` → change (`caused_by` edge, incident→change); `problem_id` → problem (`problem`); `rfc` → change (`remediation`, reason `"raised to fix"`). A set reference whose GET returns null → `setStatus(3, "restricted", "<field> is set but you can't read that record")`; same for `cmdb_ci` in layer 2.
- Wave 4: CIs from `change.cmdb_ci` and `task_ci` (`task=<change>`, field `ci_item`) → nodes (layer 4) with `change_ci` edges; their services via `walkUp(…, 1)` not already impacted → `impact: "exposed"`, edge `in_service`.
- Wave 5: since = `now - days` formatted `YYYY-MM-DD HH:mm:ss`; three queries on `incident` (`cmdb_ciIN`, `business_serviceIN`, `category=`) each with `^sys_id!=<root>^opened_at>=<since>`, limit 50; text candidates kept only if `textMatches`. Score = sum of `MATCH_WEIGHT` over reasons; sort by score desc then `opened_at` desc; one `similar` edge per incident from the root with `reason` = matched reasons joined by `", "` (`same CI`, `same service`, `similar text`).
- Wave 6: `walkUp(sn, [...impacted, ...exposed, ...wave-2/4 CIs], 3)`; keep services not already shown; drop any with an active incident (`incident` `active=true^business_serviceIN…` and `active=true^cmdb_ciIN…`); `score = riskScore(paths, busines_criticality)`; sort desc; edge `depends_on` from the `from` node with `reason` `"depends on <label of via[0] or from>"`; `impact: "at_risk"`.
- Services get `down: true` when `operational_status` display value is not `Operational` (value `"1"` is operational).
- Every node gets `fields: toFields(...)` and `url: recordUrl(...)`.
- Partial failure: each wave runs inside its own try/catch; an `SNError` there sets that layer to `setStatus(n, "error", err.message)` and traversal continues with the next wave (the root fetch is the only call allowed to fail the whole tool).

Summary format (exact first line; other lines omitted when their layer is empty):
```
INC0101: caused by CHG0030 · 3 services impacted · 4 similar incidents · 2 services at risk
Impacted services: Email, Outlook Web
Caused by: CHG0030 "Patch mail cluster" (Implement)
Change also touches: mail-srv-02 → Calendar (exposed)
Similar incidents: INC0107 (same CI), INC0110 (similar text)
At risk: SharePoint (depends on mail-srv-01, score 5)
Restricted: Cause: caused_by is set but you can't read that record
Not recorded: Cause, Change reach
```
When there is no causing change the first line drops the `caused by …` part (`INC0101: 3 services impacted · …`).

- [ ] **Step 1: Write the failing tests** with a fixture builder in the test file (incident INC0101 on CI `mail-srv-01` and service `Email`, `caused_by` CHG0030 whose `task_ci` has `mail-srv-02` in service `Calendar`; `SharePoint` depends on `Email` via `Depends on::Used by`; INC0107 same CI 3 days ago; INC0200 same CI 60 days ago):
  - `builds the story layers`: layer 2 contains Email (`impacted`) and mail-srv-01; layer 3 has CHG0030 with a `caused_by` edge; layer 4 has Calendar `exposed`; layer 5 has INC0107 and not INC0200; layer 6 has SharePoint `at_risk` with `score >= 1`.
  - `rfc is remediation not cause`: incident with only `rfc` → edge kind `remediation`, summary has no `caused by`.
  - `cmdb_ci that is a service`: `cmdb_ci` = Email → node type `service`, `impact: "impacted"`.
  - `at-risk excludes services with an open incident`.
  - Review Focus 1 `sparse incident`: no CI/service/cause → only the root node, layers 2–6 `empty`, summary contains `Not recorded:`.
  - Review Focus 4 `fan-out is capped`: mail-srv-01 used by 40 services → layer 2 has 15 services + `more:2`.
  - Review Focus 5 `restricted cause`: `caused_by` = id not in the fake → layer 3 `restricted`.
  - `summary first line`: exact string for the fixture.
  - `a failing wave marks its layer error`: make `task_ci` queries fail in the fake (unsupported clause or route override) → layer 4 `status: "error"`, layers 5–6 still built.
- [ ] **Step 2: Run** `npx vitest run test/impact-traverse.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `incidentGraph` and `summarize`.
- [ ] **Step 4: Run** again, then `npm test`. Expected: PASS, no other suite broken.
- [ ] **Step 5: Commit** `feat(impact): incident traversal and summary`.

---

### Task 5: Change traversal

**Files:**
- Modify: `src/handlers/impact/traverse.ts`, `src/handlers/impact/summary.ts`
- Test: `test/impact-traverse.test.ts`

**Interfaces:**
- Produces: `changeGraph(sn: SNClient, change: Row, opts: TraverseOptions): Promise<ImpactGraph>` (row fetched with `COLUMNS.change` + `sys_id, cmdb_ci`).

Layers: 1 `Change`, 2 `What it touches`, 3 `What it caused`, 4 `Incident reach`, 5 `Similar incidents`, 6 `At risk`, following the spec's "Traversal (change entry point)". Wave 3 queries `incident` `caused_by=<change>` (edge change→incident `caused_by`) and `rfc=<change>` (edge `remediation`, reason `"raised to fix"`), plus their `problem_id`s. Wave 5 = incidents in the window on the change's CIs/services that have no edge to the change, reason `same CI` / `same service`. Reuse the incident-wave helpers rather than duplicating them. Summary first line: `CHG0030: caused 2 incidents · 3 services impacted · 1 similar incident · 2 services at risk` (singular/plural by count).

- [ ] **Step 1: Write the failing tests:** `change root story` (caused incidents in layer 3, their services in layer 4, unlinked incident on the same CI in layer 5); `change summary first line` exact string.
- [ ] **Step 2: Run** `npx vitest run test/impact-traverse.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `changeGraph` and the change summary line.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(impact): change entry point`.

---

### Task 6: Handlers, seed server, version and README

**Files:**
- Create: `src/handlers/impact.ts`
- Modify: `src/handlers/index.ts` (spread `impactHandlers`), `data/store.seed.json` (append server), `package.json` (version `0.3.0` via `npm version 0.3.0 --no-git-tag-version`), `README.md` (feature bullet + "Impact graph" section with example prompts; "9 ready-made servers" → 10)
- Test: `test/impact-handlers.test.ts`

**Interfaces:**
- Consumes: `incidentGraph`, `changeGraph`, `TABLE`, `COLUMNS`, `toFields`, `recordUrl`, `errorResult` (from `src/handlers/types.ts`).
- Produces:
  - `resolveRecord(sn: SNClient, record: string): Promise<{ type: "incident" | "change"; row: Row } | null>`: trims and uppercases; `INC…` → `incident` by `number=`; `CHG…` → `change_request` by `number=`; 32 hex chars → GET incident, then change_request; otherwise null.
  - `impactHandlers: HandlerRegistry` with
    - `"impact.graph"`: args `{ record: string; days?: number }` (days default 30, clamped 1–365) → `{ text: graph.summary, structured: graph }`; null → `errorResult("not_found", \`No incident or change found for "${record}".\`)`.
    - `"impact.details"`: args `{ id: string; type: "incident"|"change"|"problem"|"ci"|"service" }` → `{ text, structured: { fields, url } }`; missing → `errorResult("not_found", …)`.
- Seed server (append to `servers`, new UUIDs): `name: "impact-graph"`, description "See the impact of an incident or change as a live graph: cause, impacted services, similar incidents and services at risk.", `port: 7840`, `appsEnabled: true`, `identity: "service"`, `addedIn: "0.3.0"`, `apps: [{ uri: "ui://impact-graph/impact-graph", name: "Impact graph", description: "Live graph of an incident's or change's impact.", bundle: "apps/impact-graph/dist/index.html" }]`, tools:
  - `impact_graph`: `kind: "handler"`, `handler: "impact.graph"`, method POST, endpoint "", apiType "scripted", parameters `record` (string, required, body, "Incident or change number (INC…/CHG…) or sys_id") and `days` (number, optional, body, "Look-back window for similar incidents, default 30"), `ui: { resourceUri: "ui://impact-graph/impact-graph", visibility: ["model", "app"] }`. Description: "Show the impact of an incident or change as a live graph in the chat. Use it whenever the user asks about impact, blast radius, what an incident affects, what caused it, or what a change broke. Traces the cause (change, problem), impacted services, what else the change touches, similar recent incidents, and services at risk through CMDB dependencies (an estimate from relationships, not a prediction model). The text result summarises the same chain."
  - `impact_node_details`: handler `impact.details`, parameters `id` (string, required) and `type` (string, required), `ui: { resourceUri: "ui://impact-graph/impact-graph", visibility: ["app"] }`.
- `days` and `layers` notes: the spec's optional `layers` input is omitted (the app's legend toggles cover it); `impact_expand` is deferred, as the spec allows.

- [ ] **Step 1: Write the failing tests:**
  - Review Focus 2 `resolves lowercase numbers, sys_ids and unknowns`: `"inc0101"` → incident; a change sys_id → change; `"INC9999"` → `impact.graph` returns `isError` with `structured.error === "not_found"`.
  - `impact.graph returns summary text and structured graph`.
  - `impact.details returns only curated fields`.
  - `seed has the impact-graph server`: parse `data/store.seed.json`; server exists with port 7840, `addedIn: "0.3.0"`, both tools' handlers exist in `handlers`, all seed ports unique.
- [ ] **Step 2: Run** `npx vitest run test/impact-handlers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `impact.ts`, register it, add the seed entry, bump the version, update the README.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(impact): impact-graph server and tools`.

---

### Task 7: The Impact graph app

**Files:**
- Create: `apps/impact-graph/index.html` (same skeleton as `apps/change-approvals/index.html`, title "Impact graph"), `apps/impact-graph/model.ts` (pure, no DOM, no cytoscape import), `apps/impact-graph/styles.ts` (Cytoscape stylesheet), `apps/impact-graph/main.ts`, `apps/impact-graph/style.css`, `apps/impact-graph/fcose.d.ts` (`declare module "cytoscape-fcose"` if the package ships no types)
- Modify: `package.json` devDependencies: `npm install -D cytoscape cytoscape-fcose` (plus `@types/cytoscape` only if `cytoscape` ships no types); record the installed exact versions
- Test: `test/impact-app-model.test.ts`

**Interfaces:**
- Consumes: the `ImpactGraph` JSON (import the type from `../../src/handlers/impact/types` as a type-only import); shell API from `apps/_shared/shell` (`createShell({ name, onToolResult })`, `shell.call`, `shell.openLink`, `el`, `banner`, `loading`).
- Produces (`model.ts`):
  - `toElements(g: ImpactGraph): { group: "nodes" | "edges"; data: Record<string, unknown>; classes: string }[]`: node classes `type-<type>` plus `root`, `impact-<impact>`, `down` as applicable; edge classes `kind-<kind>`; edge `data.label` = `reason` for `similar`/`depends_on`/`remediation`.
  - `revealWaves(g: ImpactGraph): string[][]`: node ids grouped by layer ascending (overflow `more` nodes in their layer).
  - `headerText(g: ImpactGraph): string`: equals the first line of `g.summary`.
  - `legendItems(g: ImpactGraph): { layer: number; name: string; count: number; status: LayerStatus; note?: string }[]`

Behaviour (spec "App" section; values pinned here):
- On `onToolResult` with a graph: header from `headerText`; Cytoscape with `fcose` (`animate: true`, `randomize: false` after the first wave); add wave 1, run layout, then each next wave every **400 ms**: add its nodes and edges at opacity 0, fade to 1 over 300 ms, re-run the layout on the whole graph with animation so existing nodes ease into place.
- Styles: one shape and colour per type; root larger with a thick border; `impact-impacted` red, `impact-exposed` orange, `impact-at_risk` amber with dashed border and a pulse (animate border width every 1.2 s); `down` adds a small "down" label suffix; `kind-similar` dotted with label; `kind-remediation` green labelled "fix". Read colours from CSS variables so light and dark themes both work.
- Interaction: drag/zoom/pan (Cytoscape defaults); "Fit" button; hover dims everything except the node's closed neighbourhood; click opens a side panel with the node's `fields` (label: value rows) and an "Open in ServiceNow" button calling `shell.openLink(url)`; if `fields` is empty it calls `impact_node_details`. The legend lists `legendItems`; clicking an entry toggles that layer's nodes; `empty`/`restricted` entries show their note in muted text and cannot be toggled.
- Error result: `banner(root, "error", message)`.

- [ ] **Step 1: Write the failing tests** for `model.ts` using the Task 4 graph shape as a literal fixture: classes for root, at-risk and down service; `revealWaves` order; `headerText` equals summary first line; `legendItems` carries `restricted` with note.
- [ ] **Step 2: Run** `npx vitest run test/impact-app-model.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `model.ts`; run the test again. Expected: PASS.
- [ ] **Step 4: Implement** `styles.ts`, `main.ts`, `style.css`, `index.html`; install the dependencies.
- [ ] **Step 5: Run** `npm run build:apps && npm run typecheck && npm test`. Expected: `[apps] built impact-graph → apps/impact-graph/dist/index.html`, no type errors, all tests pass. Then `grep -c "https://" apps/impact-graph/dist/index.html` shows no runtime fetch URLs from cytoscape (license comments are fine).
- [ ] **Step 6: Manual check** against a PDI with demo links in place: start `npm run dev`, connect Claude Desktop to `http://localhost:7840/mcp` (via `mcp-remote`), ask "what's the impact of INC0010001?"; the graph builds in waves, panel and legend work, light and dark both readable. Record what was seen in the PR description.
- [ ] **Step 7: Commit** `feat(impact): live impact graph app`.
