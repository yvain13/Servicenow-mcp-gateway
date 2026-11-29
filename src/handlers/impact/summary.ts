// Plain-text summary of an impact graph: one headline plus one line per non-empty layer.
import type { GraphEdge, GraphNode, ImpactGraph } from "./types.js";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function summarize(g: ImpactGraph): string {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const label = (id: string) => byId.get(id)?.label ?? id;
  const overflow = (n: number) => g.layers.find((l) => l.n === n)?.overflow ?? 0;
  const edges = (kind: GraphEdge["kind"], from = g.root) => g.edges.filter((e) => e.kind === kind && e.source === from);
  const withImpact = (impact: GraphNode["impact"]) => g.nodes.filter((n) => n.type === "service" && n.impact === impact);
  const more = (n: number) => (overflow(n) ? `, +${overflow(n)} more` : "");
  const task = (n: GraphNode | undefined, id: string) =>
    n ? `${n.label} "${n.fields.short_description ?? ""}"${n.fields.state ? ` (${n.fields.state})` : ""}` : id;

  const impacted = withImpact("impacted");
  const similar = g.nodes.filter((n) => n.layer === 5 && n.type !== "more");
  const risky = withImpact("at_risk");
  const causes = edges("caused_by");

  const isChange = byId.get(g.root)?.type === "change";
  const causedTotal = g.counts?.caused ?? causes.length;
  const impactedTotal = isChange ? Math.max(g.counts?.impacted ?? 0, impacted.length) : impacted.length + overflow(2);
  const head = [
    isChange
      ? `caused ${plural(causedTotal, "incident", "incidents")}`
      : causes.length
        ? `caused by ${causes.map((e) => label(e.target)).join(", ")}`
        : "",
    `${plural(impactedTotal, "service", "services")} impacted`,
    plural(similar.length + overflow(5), "similar incident", "similar incidents"),
    isChange && g.counts?.downstream ? plural(g.counts.downstream, "incident via dependency", "incidents via dependency") : "",
    `${plural(risky.length + overflow(6), "service", "services")} at risk`,
  ].filter(Boolean);
  const lines = [`${label(g.root)}: ${head.join(" · ")}`];
  const add = (title: string, parts: string[], tail = "") => {
    if (parts.length) lines.push(`${title}: ${parts.join(", ")}${tail}`);
  };

  add("Impacted services", impacted.map((n) => n.label), isChange ? (impactedTotal > impacted.length ? `, +${impactedTotal - impacted.length} more` : "") : more(2));
  if (isChange) {
    add("Caused incidents", causes.map((e) => task(byId.get(e.target), e.target)), causedTotal > causes.length ? `, +${causedTotal - causes.length} more` : "");
    add("Raised to fix", edges("remediation").map((e) => task(byId.get(e.target), e.target)));
    const viaDep = g.nodes
      .filter((n) => n.layer === 4 && n.type === "incident")
      .flatMap((n) => {
        const e = g.edges.find((x) => x.source === n.id && (x.kind === "affects_ci" || x.kind === "in_service"));
        return e ? [`${n.label} on ${label(e.target)} (${e.reason}, score ${n.score ?? 0})`] : [];
      });
    const dTotal = g.counts?.downstream ?? viaDep.length;
    add("Via dependency", viaDep, dTotal > viaDep.length ? `, +${dTotal - viaDep.length} more` : "");
    add("Problems", g.edges.filter((e) => e.kind === "problem").map((e) => `${label(e.target)} (${label(e.source)})`));
  } else {
    add("Caused by", causes.map((e) => task(byId.get(e.target), e.target)));
    add("Problem", edges("problem").map((e) => task(byId.get(e.target), e.target)));
    add("Raised to fix", edges("remediation").map((e) => task(byId.get(e.target), e.target)));
  }

  const touches: string[] = [];
  const exposedIds = new Set(withImpact("exposed").map((n) => n.id));
  for (const n of g.nodes.filter((x) => x.layer === 4 && x.type !== "more")) {
    if (n.type === "service") {
      if (exposedIds.has(n.id) && !g.edges.some((e) => e.kind === "in_service" && e.target === n.id && byId.get(e.source)?.layer === 4))
        touches.push(`${n.label} (exposed)`);
      continue;
    }
    const svcs = g.edges.filter((e) => e.kind === "in_service" && e.source === n.id && exposedIds.has(e.target));
    if (svcs.length) for (const e of svcs) touches.push(`${n.label} → ${label(e.target)} (exposed)`);
    else touches.push(n.label);
  }
  if (!isChange) add("Change also touches", touches, more(4));

  add("Similar incidents", edges("similar").map((e) => `${label(e.target)} (${e.reason})`), more(5));
  add(
    "At risk",
    risky.map((n) => {
      const e = g.edges.find((x) => x.kind === "depends_on" && x.target === n.id);
      return `${n.label} (${[e?.reason, `score ${n.score ?? 0}`].filter(Boolean).join(", ")})`;
    }),
    more(6),
  );

  const rest = g.layers.filter((l) => l.n > 1);
  add("Restricted", rest.filter((l) => l.status === "restricted").map((l) => `${l.name}: ${l.note ?? ""}`));
  add("Errors", rest.filter((l) => l.status === "error").map((l) => `${l.name}: ${l.note ?? ""}`));
  add("Not recorded", rest.filter((l) => l.status === "empty").map((l) => l.name));
  return lines.join("\n");
}
