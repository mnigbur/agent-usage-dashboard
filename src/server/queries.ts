import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { PRICES_AS_OF } from "../domain/pricing.ts";

export interface Filters {
  from: number;
  to: number;
  source: string | null;
  project: string | null;
  model: string | null;
  origin: string | null;
  effort: string | null;
}

const DAY = "date(ts/1000,'unixepoch','localtime')";
const SCOPE = `WITH f AS (SELECT id FROM sessions WHERE has_reply=1
  AND ($source IS NULL OR source=$source) AND ($project IS NULL OR project=$project) AND ($origin IS NULL OR origin=$origin)
  AND ($model IS NULL OR id IN (SELECT session_id FROM session_models WHERE model=$model))
  AND ($effort IS NULL OR id IN (SELECT session_id FROM usage WHERE effort=$effort)))`;

type Row = Record<string, any>;

const SOURCES = ["claude", "codex", "agy"];

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "not recorded"];
const effortRank = (name: string) => (EFFORT_ORDER.indexOf(name) + 1 || EFFORT_ORDER.length);

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

export class Queries {
  constructor(private readonly db: Database) {}

  private all(sql: string, filters: Filters): Row[] {
    return this.db.query(sql).all({ $from: filters.from, $to: filters.to, $source: filters.source, $project: filters.project, $model: filters.model, $origin: filters.origin, $effort: filters.effort } as any) as Row[];
  }

  private one(sql: string, filters: Filters): Row {
    return this.all(sql, filters)[0] ?? {};
  }

  private dayAxis(filters: Filters): string[] {
    let start = filters.from;
    if (start <= 0) start = (this.db.query("SELECT MIN(started_at) AS m FROM sessions").get() as Row).m ?? Date.now();
    const end = Math.min(filters.to, Date.now());
    const days: string[] = [];
    const cursor = new Date(start);
    cursor.setHours(12, 0, 0, 0);
    while (cursor.getTime() <= end + 12 * 3600_000) {
      const y = cursor.getFullYear();
      const m = String(cursor.getMonth() + 1).padStart(2, "0");
      const d = String(cursor.getDate()).padStart(2, "0");
      days.push(`${y}-${m}-${d}`);
      cursor.setDate(cursor.getDate() + 1);
    }
    return days;
  }

  /** Shapes "day, series, value" rows into one aligned array per series, keeping the given order. */
  private series(days: string[], rows: Row[], order?: string[]) {
    const index = new Map(days.map((day, i) => [day, i]));
    const byName = new Map<string, number[]>();
    for (const name of order ?? []) byName.set(name, days.map(() => 0));
    for (const row of rows) {
      const i = index.get(row.day);
      if (i === undefined) continue;
      if (!byName.has(row.name)) byName.set(row.name, days.map(() => 0));
      byName.get(row.name)![i]! += row.value ?? 0;
    }
    return [...byName.entries()].filter(([, values]) => values.some((v) => v !== 0)).map(([name, values]) => ({ name, values }));
  }

  /** The seven costliest models of all time keep a fixed colour; anything else folds into "Other". */
  private modelOrder(): string[] {
    return (this.db.query("SELECT model FROM usage GROUP BY model ORDER BY SUM(cost) DESC LIMIT 7").all() as Row[]).map((r) => r.model);
  }

  options() {
    const list = (sql: string) => (this.db.query(sql).all() as Row[]).map((r) => r.v);
    return {
      sources: list("SELECT DISTINCT source v FROM sessions WHERE has_reply=1 ORDER BY 1"),
      origins: list("SELECT DISTINCT origin v FROM sessions WHERE has_reply=1 ORDER BY 1"),
      projects: list("SELECT project v FROM sessions WHERE has_reply=1 GROUP BY project ORDER BY SUM(cost) DESC"),
      models: list("SELECT model v FROM usage GROUP BY model ORDER BY SUM(cost) DESC"),
      modelOrder: this.modelOrder(),
      efforts: list("SELECT DISTINCT effort v FROM usage WHERE effort IS NOT NULL").sort((a, b) => effortRank(a) - effortRank(b)),
    };
  }

  status() {
    const last = this.db.query("SELECT * FROM import_runs ORDER BY id DESC LIMIT 1").get() as Row | null;
    const lastOk = this.db.query("SELECT finished_at FROM import_runs WHERE ok=1 ORDER BY id DESC LIMIT 1").get() as Row | null;
    return { running: last ? last.finished_at === null : false, lastSuccess: lastOk?.finished_at ?? null, lastError: last?.ok === 0 ? last.error : null };
  }

  overview(f: Filters) {
    const days = this.dayAxis(f);
    const t = this.one(`${SCOPE} SELECT COUNT(*) sessions, COALESCE(SUM(turns),0) turns, COALESCE(SUM(active_ms),0) active_ms FROM sessions s JOIN f ON s.id=f.id WHERE started_at>=$from AND started_at<$to`, f);
    const u = this.one(`${SCOPE} SELECT COALESCE(SUM(cost),0) cost, COALESCE(SUM(uncached_input+cache_read+cache_write+output),0) tokens FROM usage u JOIN f ON u.session_id=f.id WHERE ts>=$from AND ts<$to AND ($model IS NULL OR model=$model) AND ($effort IS NULL OR effort=$effort)`, f);
    const c = this.one(`${SCOPE} SELECT COUNT(*) calls, COALESCE(SUM(outcome='tool_failure'),0) failures FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ts>=$from AND ts<$to`, f);
    const sub = this.one(`${SCOPE} SELECT COUNT(*) n FROM subagent_runs r JOIN f ON r.session_id=f.id WHERE started_at>=$from AND started_at<$to`, f);
    const prs = this.one(`${SCOPE} SELECT COUNT(*) n FROM prs p JOIN f ON p.session_id=f.id WHERE state='merged' AND merged_at>=$from AND merged_at<$to`, f);
    const sourceName = "substr(session_id, 1, instr(session_id, ':') - 1)";
    const costDaily = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, ${sourceName} name, SUM(cost) value FROM usage u JOIN f ON u.session_id=f.id WHERE ts>=$from AND ts<$to AND ($model IS NULL OR model=$model) AND ($effort IS NULL OR effort=$effort) GROUP BY 1,2`, f), SOURCES);
    const sessionsDaily = this.series(days, this.all(`${SCOPE} SELECT date(started_at/1000,'unixepoch','localtime') day, origin name, COUNT(*) value FROM sessions s JOIN f ON s.id=f.id WHERE started_at>=$from AND started_at<$to GROUP BY 1,2`, f), ["t3", "orca", "terminal", "automation"]);
    const heat = this.all(`${SCOPE} SELECT CAST(strftime('%w',ts/1000,'unixepoch','localtime') AS INT) dow, CAST(strftime('%H',ts/1000,'unixepoch','localtime') AS INT) hour, COUNT(*) n FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ts>=$from AND ts<$to GROUP BY 1,2`, f);
    const projects = this.all(`${SCOPE} SELECT project name, SUM(u.cost) value, COUNT(DISTINCT s.id) sessions FROM usage u JOIN f ON u.session_id=f.id JOIN sessions s ON s.id=u.session_id WHERE ts>=$from AND ts<$to AND ($model IS NULL OR model=$model) AND ($effort IS NULL OR effort=$effort) GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, f);
    return { tiles: { ...t, ...u, calls: c.calls, failures: c.failures, subagents: sub.n, merged: prs.n }, days, costDaily, sessionsDaily, heat, projects };
  }

  cost(f: Filters) {
    const days = this.dayAxis(f);
    const order = this.modelOrder();
    const usageWhere = "ts>=$from AND ts<$to AND ($model IS NULL OR model=$model) AND ($effort IS NULL OR effort=$effort)";
    const byDayModel = this.all(`${SCOPE} SELECT ${DAY} day, model name, SUM(cost) value FROM usage u JOIN f ON u.session_id=f.id WHERE ${usageWhere} GROUP BY 1,2`, f)
      .map((r) => ({ ...r, name: order.includes(r.name) ? r.name : "Other" }));
    const models = this.all(`${SCOPE} SELECT model name, SUM(cost) value, SUM(uncached_input) uncached, SUM(cache_read) cache_read, SUM(cache_write) cache_write, SUM(output) output, SUM(thinking) thinking, MIN(est_cost = 0) unpriced FROM usage u JOIN f ON u.session_id=f.id WHERE ${usageWhere} GROUP BY 1 ORDER BY 2 DESC`, f);
    const totals = this.one(`${SCOPE} SELECT COALESCE(SUM(cost),0) cost, COALESCE(SUM(uncached_input),0) uncached, COALESCE(SUM(cache_read),0) cache_read, COALESCE(SUM(cache_write),0) cache_write, COALESCE(SUM(output),0) output, COALESCE(SUM(thinking),0) thinking,
      COALESCE(SUM(CASE WHEN subagent_id IS NULL THEN 0 ELSE cost END),0) subagent_cost,
      COALESCE(SUM(CASE WHEN session_id NOT LIKE 'claude:%' THEN cost ELSE 0 END),0) estimated_cost FROM usage u JOIN f ON u.session_id=f.id WHERE ${usageWhere}`, f);
    const cacheDaily = this.all(`${SCOPE} SELECT ${DAY} day, 'Cache read share' name, 100.0 * SUM(cache_read) / NULLIF(SUM(uncached_input+cache_read+cache_write),0) value FROM usage u JOIN f ON u.session_id=f.id WHERE ${usageWhere} GROUP BY 1`, f);
    const projects = this.all(`${SCOPE} SELECT project name, SUM(u.cost) value FROM usage u JOIN f ON u.session_id=f.id JOIN sessions s ON s.id=u.session_id WHERE ${usageWhere} GROUP BY 1 ORDER BY 2 DESC LIMIT 15`, f);
    const costliest = this.all(`${SCOPE} SELECT s.id, s.title, s.project, s.primary_model, SUM(u.cost) cost, s.started_at FROM usage u JOIN f ON u.session_id=f.id JOIN sessions s ON s.id=u.session_id WHERE ${usageWhere} GROUP BY s.id ORDER BY cost DESC LIMIT 10`, f);
    const running = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, 'Total' name, SUM(cost) value FROM usage u JOIN f ON u.session_id=f.id WHERE ${usageWhere} GROUP BY 1`, f));
    let sum = 0;
    const cumulative = running.map((series) => ({ name: "Running total", values: series.values.map((v) => (sum += v)) }));
    const outputByModel = this.all(`${SCOPE} SELECT ${DAY} day, model name, SUM(output) value FROM usage u JOIN f ON u.session_id=f.id WHERE ${usageWhere} GROUP BY 1,2`, f).map((r) => ({ ...r, name: order.includes(r.name) ? r.name : "Other" }));
    const origins = this.all(`${SCOPE} SELECT s.origin name, SUM(u.cost) value FROM usage u JOIN f ON u.session_id=f.id JOIN sessions s ON s.id=u.session_id WHERE ${usageWhere} GROUP BY 1 ORDER BY 2 DESC`, f);
    const perSession = this.all(`${SCOPE} SELECT SUM(cost) c FROM usage u JOIN f ON u.session_id=f.id WHERE ${usageWhere} GROUP BY session_id`, f);
    const costBuckets = [["under $0.10", 0.1], ["$0.10 to $1", 1], ["$1 to $10", 10], ["$10 to $50", 50], ["over $50", Infinity]] as const;
    const costHistogram = costBuckets.map(([name]) => ({ name, value: 0, total: 0 }));
    for (const { c } of perSession) {
      const bucket = costHistogram[costBuckets.findIndex(([, limit]) => c < limit)]!;
      bucket.value += 1;
      bucket.total += c;
    }
    return { cumulative, outputByModel: this.series(days, outputByModel, [...order, "Other"]), origins, costHistogram, days, order, costByModel: this.series(days, byDayModel, [...order, "Other"]), models, totals, cacheDaily: this.series(days, cacheDaily), projects, costliest };
  }

  tools(f: Filters) {
    const days = this.dayAxis(f);
    const where = "ts>=$from AND ts<$to AND outcome<>'pending'";
    const categories = this.all(`${SCOPE} SELECT category name, COUNT(*) value, SUM(outcome='tool_failure') failures FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, f);
    const daily = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, category name, COUNT(*) value FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ${where} GROUP BY 1,2`, f));
    const rows = this.all(`${SCOPE} SELECT name, category, duration_ms, outcome FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ${where}`, f);
    const byName = new Map<string, { name: string; category: string; calls: number; failures: number; denials: number; durations: number[] }>();
    for (const row of rows) {
      let entry = byName.get(row.name);
      if (!entry) byName.set(row.name, (entry = { name: row.name, category: row.category, calls: 0, failures: 0, denials: 0, durations: [] }));
      entry.calls += 1;
      if (row.outcome === "tool_failure") entry.failures += 1;
      if (row.outcome === "denial") entry.denials += 1;
      if (row.duration_ms !== null) entry.durations.push(row.duration_ms);
    }
    const table = [...byName.values()].sort((a, b) => b.calls - a.calls).map(({ durations, ...entry }) => {
      durations.sort((a, b) => a - b);
      return { ...entry, p50: percentile(durations, 0.5), p95: percentile(durations, 0.95) };
    });
    const commands = this.all(`${SCOPE} SELECT detail name, COUNT(*) value, SUM(outcome='tool_failure') failures FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ${where} AND category='Shell' AND detail IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 20`, f);
    const durations = this.all(`${SCOPE} SELECT category name, duration_ms d FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ${where} AND duration_ms IS NOT NULL`, f);
    const buckets = [["under 1s", 1000], ["1 to 10s", 10_000], ["10 to 60s", 60_000], ["1 to 5m", 300_000], ["over 5m", Infinity]] as const;
    const histogram = buckets.map(([name]) => ({ name, value: 0 }));
    for (const { d } of durations) histogram[buckets.findIndex(([, limit]) => d < limit)]!.value += 1;
    const timeByCategory = this.all(`${SCOPE} SELECT category name, SUM(duration_ms) value FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ${where} AND duration_ms IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, f);
    const callCounts = this.all(`${SCOPE} SELECT COUNT(*) n FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ${where} GROUP BY session_id`, f);
    const callBuckets = [["1 to 5", 6], ["6 to 20", 21], ["21 to 50", 51], ["51 to 200", 201], ["over 200", Infinity]] as const;
    const callsPerSession = callBuckets.map(([name]) => ({ name, value: 0 }));
    for (const { n } of callCounts) callsPerSession[callBuckets.findIndex(([, limit]) => n < limit)]!.value += 1;
    return { timeByCategory, callsPerSession, days, categories, daily, table, commands, histogram };
  }

  failures(f: Filters, hideExits: boolean) {
    const days = this.dayAxis(f);
    const exitClause = hideExits ? "AND COALESCE(failure_kind,'') <> 'non_zero_exit'" : "";
    const toolBase = `FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ts>=$from AND ts<$to ${exitClause}`;
    const counts = this.one(`${SCOPE} SELECT COUNT(*) calls, COALESCE(SUM(outcome='tool_failure'),0) tool_failure, COALESCE(SUM(outcome='denial'),0) denial, COALESCE(SUM(outcome='interruption'),0) tool_interruption, COALESCE(SUM(failure_kind='non_zero_exit'),0) exits ${toolBase}`, f);
    const eventBase = "FROM events e JOIN f ON e.session_id=f.id WHERE ts>=$from AND ts<$to";
    const ev = this.one(`${SCOPE} SELECT COALESCE(SUM(kind='interruption'),0) interruption, COALESCE(SUM(kind='provider_error'),0) provider_error, COALESCE(SUM(kind='turn_failure'),0) turn_failure ${eventBase}`, f);
    const dailyTool = this.all(`${SCOPE} SELECT ${DAY} day, CASE outcome WHEN 'tool_failure' THEN 'Tool Failure' WHEN 'denial' THEN 'Denial' ELSE 'Interruption' END name, COUNT(*) value ${toolBase} AND outcome IN ('tool_failure','denial','interruption') GROUP BY 1,2`, f);
    const dailyEvent = this.all(`${SCOPE} SELECT ${DAY} day, CASE kind WHEN 'interruption' THEN 'Interruption' WHEN 'provider_error' THEN 'Provider Error' ELSE 'Turn Failure' END name, COUNT(*) value ${eventBase} AND kind IN ('interruption','provider_error','turn_failure') GROUP BY 1,2`, f);
    const daily = this.series(days, [...dailyTool, ...dailyEvent], ["Tool Failure", "Denial", "Interruption", "Provider Error", "Turn Failure"]);
    const rate = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, 'Failure rate' name, 100.0*SUM(outcome='tool_failure')/COUNT(*) value ${toolBase} GROUP BY 1`, f));
    const kinds = this.all(`${SCOPE} SELECT failure_kind name, COUNT(*) value ${toolBase} AND outcome='tool_failure' GROUP BY 1 ORDER BY 2 DESC`, f);
    const denials = this.all(`${SCOPE} SELECT failure_kind name, COUNT(*) value ${toolBase} AND outcome='denial' GROUP BY 1 ORDER BY 2 DESC`, f);
    const providers = this.all(`${SCOPE} SELECT subkind name, COUNT(*) value ${eventBase} AND kind='provider_error' GROUP BY 1 ORDER BY 2 DESC`, f);
    const exitCodes = this.all(`${SCOPE} SELECT CAST(exit_code AS TEXT) name, COUNT(*) value FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ts>=$from AND ts<$to AND failure_kind='non_zero_exit' GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, f);
    const tools = this.all(`${SCOPE} SELECT name, category, COUNT(*) calls, SUM(outcome='tool_failure') failures, 100.0*SUM(outcome='tool_failure')/COUNT(*) rate ${toolBase} GROUP BY 1 HAVING calls>=10 AND failures>0 ORDER BY failures DESC LIMIT 15`, f);
    const recent = this.all(`${SCOPE} SELECT c.session_id, c.ts, c.name, c.outcome, c.failure_kind, c.exit_code, c.error_text, s.project ${toolBase.replace("FROM tool_calls c JOIN f ON c.session_id=f.id", "FROM tool_calls c JOIN f ON c.session_id=f.id JOIN sessions s ON s.id=c.session_id")} AND outcome IN ('tool_failure','denial') ORDER BY c.ts DESC LIMIT 40`, f);
    const rateBy = (column: string, minimum: number, limit: number) => this.all(`${SCOPE} SELECT COALESCE(${column},'unknown') name, 100.0*SUM(c.outcome='tool_failure')/COUNT(*) value, COUNT(*) calls FROM tool_calls c JOIN f ON c.session_id=f.id JOIN sessions s ON s.id=c.session_id WHERE c.ts>=$from AND c.ts<$to ${exitClause} GROUP BY 1 HAVING calls>=${minimum} ORDER BY value DESC LIMIT ${limit}`, f);
    const rateByCategory = rateBy("c.category", 20, 9);
    const rateByProject = rateBy("s.project", 50, 10);
    const rateByModel = rateBy("s.primary_model", 50, 8);
    const heat = this.all(`${SCOPE} SELECT CAST(strftime('%w',ts/1000,'unixepoch','localtime') AS INT) dow, CAST(strftime('%H',ts/1000,'unixepoch','localtime') AS INT) hour, COUNT(*) n ${toolBase} AND outcome='tool_failure' GROUP BY 1,2`, f);
    return { rateByCategory, rateByProject, rateByModel, heat, days, counts: { ...counts, ...ev }, daily, rate, kinds, denials, providers, exitCodes, tools, recent };
  }

  delegation(f: Filters) {
    const runWhere = "r.started_at>=$from AND r.started_at<$to";
    const totals = this.one(`${SCOPE} SELECT COUNT(*) runs, COALESCE(SUM(r.kind='workflow'),0) workflow, COALESCE(SUM(outcome='failed'),0) failed, COUNT(DISTINCT r.session_id) sessions, COALESCE(MAX(spawn_depth),0) max_depth FROM subagent_runs r JOIN f ON r.session_id=f.id WHERE ${runWhere}`, f);
    const cost = this.one(`${SCOPE} SELECT COALESCE(SUM(CASE WHEN subagent_id IS NULL THEN cost END),0) main, COALESCE(SUM(CASE WHEN subagent_id IS NOT NULL THEN cost END),0) sub FROM usage u JOIN f ON u.session_id=f.id WHERE ts>=$from AND ts<$to AND ($model IS NULL OR model=$model) AND ($effort IS NULL OR effort=$effort)`, f);
    const types = this.all(`${SCOPE} SELECT COALESCE(agent_type,'(unnamed)') name, COUNT(*) value, SUM(outcome='failed') failed FROM subagent_runs r JOIN f ON r.session_id=f.id WHERE ${runWhere} GROUP BY 1 ORDER BY 2 DESC LIMIT 15`, f);
    const outcomes = this.all(`${SCOPE} SELECT outcome name, COUNT(*) value FROM subagent_runs r JOIN f ON r.session_id=f.id WHERE ${runWhere} GROUP BY 1 ORDER BY 2 DESC`, f);
    const toolScope = "FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ts>=$from AND ts<$to";
    const skills = this.all(`${SCOPE} SELECT COALESCE(detail,'(unnamed)') name, COUNT(*) value, SUM(outcome='tool_failure') failures ${toolScope} AND category='Skill' GROUP BY 1 ORDER BY 2 DESC LIMIT 20`, f);
    const mcp = this.all(`${SCOPE} SELECT mcp_server name, COUNT(*) value, SUM(outcome='tool_failure') failures, 100.0*SUM(outcome='tool_failure')/COUNT(*) rate, CAST(AVG(duration_ms) AS INT) avg_ms ${toolScope} AND mcp_server IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 20`, f);
    const hooks = this.one(`${SCOPE} SELECT COUNT(*) runs, COALESCE(SUM(duration_ms),0) ms, COALESCE(SUM(subkind='prevented_continuation'),0) prevented FROM events e JOIN f ON e.session_id=f.id WHERE ts>=$from AND ts<$to AND kind='hook'`, f);
    const t3Status = this.all("SELECT status name, COUNT(*) value FROM t3_subagents WHERE started_at>=$from AND started_at<$to GROUP BY 1 ORDER BY 2 DESC", { ...f });
    const orcaStatus = this.all("SELECT status name, COUNT(*) value FROM orca_workers WHERE started_at>=$from AND started_at<$to GROUP BY 1 ORDER BY 2 DESC", { ...f });
    const heaviest = this.all(`${SCOPE} SELECT s.id, s.title, s.project, COUNT(DISTINCT r.id) runs, s.cost FROM subagent_runs r JOIN f ON r.session_id=f.id JOIN sessions s ON s.id=r.session_id WHERE ${runWhere} GROUP BY s.id ORDER BY runs DESC LIMIT 10`, f);
    const days = this.dayAxis(f);
    const runsDaily = this.series(days, this.all(`${SCOPE} SELECT date(r.started_at/1000,'unixepoch','localtime') day, CASE r.kind WHEN 'workflow' THEN 'Workflow' ELSE 'Subagent' END name, COUNT(*) value FROM subagent_runs r JOIN f ON r.session_id=f.id WHERE ${runWhere} GROUP BY 1,2`, f), ["Subagent", "Workflow"]);
    const costByType = this.all(`${SCOPE} SELECT COALESCE(r.agent_type,'(unnamed)') name, SUM(u.cost) value FROM usage u JOIN f ON u.session_id=f.id JOIN subagent_runs r ON r.id=u.subagent_id WHERE u.ts>=$from AND u.ts<$to AND ($model IS NULL OR u.model=$model) AND ($effort IS NULL OR u.effort=$effort) GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, f);
    return { days, runsDaily, costByType, totals, cost, types, outcomes, skills, mcp, hooks, t3Status, orcaStatus, heaviest };
  }

  context(f: Filters) {
    const days = this.dayAxis(f);
    const sessionScope = "FROM sessions s JOIN f ON s.id=f.id WHERE started_at>=$from AND started_at<$to";
    const compaction = this.one(`${SCOPE} SELECT COUNT(*) n, COUNT(DISTINCT session_id) sessions, CAST(AVG(tokens_before) AS INT) before, CAST(AVG(tokens_after) AS INT) after, CAST(AVG(duration_ms) AS INT) ms FROM events e JOIN f ON e.session_id=f.id WHERE ts>=$from AND ts<$to AND kind='compaction'`, f);
    const compactDaily = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, 'Compactions' name, COUNT(*) value FROM events e JOIN f ON e.session_id=f.id WHERE ts>=$from AND ts<$to AND kind='compaction' GROUP BY 1`, f));
    const stops = this.all(`${SCOPE} SELECT reason name, SUM(n) value FROM stop_reasons r JOIN f ON r.session_id=f.id WHERE ts>=$from AND ts<$to GROUP BY 1 ORDER BY 2 DESC`, f);
    const thinkingDaily = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, 'Thinking share of output' name, 100.0*SUM(thinking)/NULLIF(SUM(output),0) value FROM usage u JOIN f ON u.session_id=f.id WHERE ts>=$from AND ts<$to AND ($model IS NULL OR model=$model) AND ($effort IS NULL OR effort=$effort) GROUP BY 1`, f));
    const thinking = this.one(`${SCOPE} SELECT COALESCE(SUM(thinking_blocks),0) blocks, COALESCE(SUM(thinking_ms),0) ms, COALESCE(SUM(slash_commands),0) slash ${sessionScope}`, f);
    const peaks = this.all(`${SCOPE} SELECT peak_context p ${sessionScope} AND peak_context>0`, f);
    const peakBuckets = [["under 50K", 50_000], ["50 to 100K", 100_000], ["100 to 200K", 200_000], ["200 to 500K", 500_000], ["over 500K", Infinity]] as const;
    const peakHistogram = peakBuckets.map(([name]) => ({ name, value: 0 }));
    for (const { p } of peaks) peakHistogram[peakBuckets.findIndex(([, limit]) => p < limit)]!.value += 1;
    const lengths = this.all(`${SCOPE} SELECT active_ms a, turns t ${sessionScope}`, f);
    const durationBuckets = [["under 1m", 60_000], ["1 to 5m", 300_000], ["5 to 30m", 1_800_000], ["30m to 2h", 7_200_000], ["over 2h", Infinity]] as const;
    const durationHistogram = durationBuckets.map(([name]) => ({ name, value: 0 }));
    const turnBuckets = [["0", 1], ["1", 2], ["2 to 5", 6], ["6 to 20", 21], ["over 20", Infinity]] as const;
    const turnHistogram = turnBuckets.map(([name]) => ({ name, value: 0 }));
    for (const { a, t } of lengths) {
      durationHistogram[durationBuckets.findIndex(([, limit]) => a < limit)]!.value += 1;
      turnHistogram[turnBuckets.findIndex(([, limit]) => t < limit)]!.value += 1;
    }
    const versions = this.all(`${SCOPE} SELECT source || ' ' || COALESCE(version,'unknown') name, COUNT(*) value ${sessionScope} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, f);
    const usageScope = "FROM usage u JOIN f ON u.session_id=f.id WHERE ts>=$from AND ts<$to AND ($model IS NULL OR model=$model) AND ($effort IS NULL OR effort=$effort)";
    const efforts = this.all(`${SCOPE} SELECT COALESCE(effort,'not recorded') name, COUNT(*) requests, SUM(output) output, SUM(thinking) thinking, 100.0*SUM(thinking)/NULLIF(SUM(output),0) share, SUM(cost) cost ${usageScope} GROUP BY 1`, f).sort((a, b) => effortRank(a.name) - effortRank(b.name));
    const effortDaily = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, COALESCE(effort,'not recorded') name, SUM(thinking) value ${usageScope} GROUP BY 1,2`, f), efforts.map((e) => e.name));
    const startDay = "date(started_at/1000,'unixepoch','localtime')";
    const peakDaily = this.series(days, this.all(`${SCOPE} SELECT ${startDay} day, 'Largest context' name, MAX(peak_context) value ${sessionScope} GROUP BY 1`, f));
    const activeDaily = this.series(days, this.all(`${SCOPE} SELECT ${startDay} day, s.source name, SUM(active_ms)/3600000.0 value ${sessionScope} GROUP BY 1,2`, f), SOURCES);
    return { peakDaily, activeDaily, efforts, effortDaily, days, compaction, compactDaily, stops, thinkingDaily, thinking, peakHistogram, durationHistogram, turnHistogram, versions };
  }

  output(f: Filters) {
    const days = this.dayAxis(f);
    const sessionScope = "FROM sessions s JOIN f ON s.id=f.id WHERE started_at>=$from AND started_at<$to";
    const day = "date(started_at/1000,'unixepoch','localtime')";
    const linesDaily = this.series(days, [
      ...this.all(`${SCOPE} SELECT ${day} day, 'Added' name, SUM(lines_added) value ${sessionScope} GROUP BY 1`, f),
      ...this.all(`${SCOPE} SELECT ${day} day, 'Removed' name, SUM(lines_removed) value ${sessionScope} GROUP BY 1`, f),
    ], ["Added", "Removed"]);
    const lines = this.one(`${SCOPE} SELECT COALESCE(SUM(lines_added),0) added, COALESCE(SUM(lines_removed),0) removed ${sessionScope}`, f);
    const toolScope = "FROM tool_calls c JOIN f ON c.session_id=f.id WHERE ts>=$from AND ts<$to";
    const git = this.one(`${SCOPE} SELECT COALESCE(SUM(git_actions LIKE '%,commit,%'),0) commits, COALESCE(SUM(git_actions LIKE '%,push,%'),0) pushes, COALESCE(SUM(git_actions LIKE '%,pr_create,%'),0) pr_create, COALESCE(SUM(git_actions LIKE '%,pr_merge,%'),0) pr_merge ${toolScope}`, f);
    const commitsDaily = this.series(days, this.all(`${SCOPE} SELECT ${DAY} day, 'Commits' name, COUNT(*) value ${toolScope} AND git_actions LIKE '%,commit,%' GROUP BY 1`, f));
    const prs = this.all(`${SCOPE} SELECT COALESCE(NULLIF(state,''),'unknown') name, COUNT(*) value FROM prs p JOIN f ON p.session_id=f.id WHERE linked_at>=$from AND linked_at<$to GROUP BY 1 ORDER BY 2 DESC`, f);
    const prRepos = this.all(`${SCOPE} SELECT COALESCE(repository,'unknown') name, COUNT(*) value FROM prs p JOIN f ON p.session_id=f.id WHERE linked_at>=$from AND linked_at<$to GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, f);
    const byProject = this.all(`${SCOPE} SELECT project name, SUM(lines_added) value, SUM(lines_removed) removed, COUNT(*) sessions ${sessionScope} GROUP BY 1 HAVING value>0 ORDER BY 2 DESC LIMIT 15`, f);
    const mergedDaily = this.series(days, this.all(`${SCOPE} SELECT date(merged_at/1000,'unixepoch','localtime') day, 'Merged PRs' name, COUNT(*) value FROM prs p JOIN f ON p.session_id=f.id WHERE state='merged' AND merged_at>=$from AND merged_at<$to GROUP BY 1`, f));
    const costPerPr = this.all(`${SCOPE} SELECT s.project name, SUM(s.cost)/SUM(COALESCE(m.merged,0)) value, SUM(COALESCE(m.merged,0)) merged_prs FROM sessions s JOIN f ON s.id=f.id LEFT JOIN (SELECT session_id, COUNT(*) merged FROM prs WHERE state='merged' GROUP BY 1) m ON m.session_id=s.id WHERE started_at>=$from AND started_at<$to GROUP BY 1 HAVING merged_prs>=3 ORDER BY value DESC LIMIT 10`, f);
    const costPerKLines = this.all(`${SCOPE} SELECT project name, SUM(s.cost)/(SUM(lines_added)/1000.0) value, SUM(lines_added) added ${sessionScope} GROUP BY 1 HAVING added>=1000 ORDER BY value DESC LIMIT 10`, f);
    return { mergedDaily, costPerPr, costPerKLines, days, linesDaily, lines, git, commitsDaily, prs, prRepos, byProject };
  }

  sessions(f: Filters, sort: string, direction: string, page: number) {
    const columns: Record<string, string> = { started: "started_at", cost: "s.cost", turns: "turns", tools: "tools", failures: "failures", active: "active_ms", peak: "peak_context", subagents: "subagents" };
    const column = columns[sort] ?? "started_at";
    const order = direction === "asc" ? "ASC" : "DESC";
    const size = 50;
    const offset = Math.max(0, page) * size;
    const rows = this.all(`${SCOPE}
      SELECT s.id, s.source, s.title, s.project, s.origin, s.primary_model, s.started_at, s.active_ms, s.turns, s.cost, s.cost_is_estimated, s.peak_context,
        COALESCE(t.tools,0) tools, COALESCE(t.failures,0) failures, COALESCE(r.subagents,0) subagents
      FROM sessions s JOIN f ON s.id=f.id
      LEFT JOIN (SELECT session_id, COUNT(*) tools, SUM(outcome='tool_failure') failures FROM tool_calls GROUP BY 1) t ON t.session_id=s.id
      LEFT JOIN (SELECT session_id, COUNT(*) subagents FROM subagent_runs GROUP BY 1) r ON r.session_id=s.id
      WHERE started_at>=$from AND started_at<$to ORDER BY ${column} ${order} NULLS LAST LIMIT ${size} OFFSET ${offset}`, f);
    const total = this.one(`${SCOPE} SELECT COUNT(*) n FROM sessions s JOIN f ON s.id=f.id WHERE started_at>=$from AND started_at<$to`, f).n;
    return { rows, total, size };
  }

  session(id: string) {
    const session = this.db.query("SELECT s.*, t.title thread_title, t.orchestrator thread_orchestrator FROM sessions s LEFT JOIN threads t ON t.id = COALESCE(s.t3_thread_id, s.orca_thread_id) WHERE s.id = ?").get(id) as Row | null;
    if (!session) return null;
    const usage = this.db.query("SELECT model, SUM(uncached_input) uncached, SUM(cache_read) cache_read, SUM(cache_write) cache_write, SUM(output) output, SUM(cost) cost FROM usage WHERE session_id = ? GROUP BY 1 ORDER BY cost DESC").all(id);
    const tools = this.db.query("SELECT ts, name, category, detail, duration_ms, outcome, failure_kind, exit_code, error_text, subagent_id FROM tool_calls WHERE session_id = ? ORDER BY ts LIMIT 3000").all(id);
    const toolTotal = (this.db.query("SELECT COUNT(*) n FROM tool_calls WHERE session_id = ?").get(id) as Row).n;
    const events = this.db.query("SELECT ts, kind, subkind, detail, tokens_before, tokens_after FROM events WHERE session_id = ? AND kind <> 'hook' ORDER BY ts LIMIT 500").all(id);
    const subagents = this.db.query("SELECT id, kind, agent_type, outcome, started_at, ended_at FROM subagent_runs WHERE session_id = ? ORDER BY started_at LIMIT 300").all(id);
    return { session: { ...session, transcript_available: session.transcript_path ? existsSync(session.transcript_path) : false }, usage, tools, toolTotal, events, subagents };
  }

  transcriptPath(id: string): string | null {
    const row = this.db.query("SELECT transcript_path p FROM sessions WHERE id = ?").get(id) as Row | null;
    return row?.p ?? null;
  }

  health() {
    const perSource = this.db.query(`SELECT s.source, COUNT(*) sessions, SUM(has_reply) replied, MIN(started_at) first, MAX(ended_at) last,
        SUM(cost_is_estimated=0) recorded_cost, SUM(git_branch IS NOT NULL) branch, SUM(lines_added IS NOT NULL) lines, SUM(t3_thread_id IS NOT NULL) linked, SUM(orca_thread_id IS NOT NULL) orca_linked,
        (SELECT COUNT(*) FROM subagent_runs r WHERE r.source=s.source) subagents
      FROM sessions s GROUP BY 1`).all() as Row[];
    const paths = this.db.query("SELECT source, transcript_path p FROM sessions").all() as Row[];
    const missing = new Map<string, number>();
    for (const row of paths) if (!row.p || !existsSync(row.p)) missing.set(row.source, (missing.get(row.source) ?? 0) + 1);
    const tools = this.db.query(`SELECT substr(session_id,1,instr(session_id,':')-1) source, COUNT(*) calls, SUM(duration_ms IS NOT NULL) timed, SUM(outcome='pending') pending, SUM(failure_kind='other') unclassified, SUM(outcome='tool_failure') failures FROM tool_calls GROUP BY 1`).all() as Row[];
    const effort = this.db.query("SELECT substr(session_id,1,instr(session_id,':')-1) source, COUNT(*) n, SUM(effort IS NOT NULL) known FROM usage GROUP BY 1").all();
    const unpriced = this.db.query("SELECT model, COUNT(*) n, SUM(output) output FROM usage WHERE est_cost=0 AND uncached_input+cache_read+cache_write+output>0 GROUP BY 1 ORDER BY 3 DESC").all();
    const runs = this.db.query("SELECT started_at, finished_at, ok, files_seen, files_changed, error FROM import_runs ORDER BY id DESC LIMIT 8").all();
    const issues = this.db.query("SELECT source, issue, n FROM parse_issues ORDER BY n DESC").all();
    const prs = this.db.query("SELECT COUNT(*) total, SUM(session_id IS NULL) unlinked, SUM(state IS NULL OR state='') no_state FROM prs").get();
    const turnFailureSessions = this.db.query("SELECT source, SUM(t3_thread_id IS NOT NULL) n FROM sessions WHERE has_reply=1 GROUP BY 1").all();
    return { perSource: perSource.map((row) => ({ ...row, missing: missing.get(row.source) ?? 0 })), effort, tools, unpriced, runs, issues, prs, turnFailureSessions, pricesAsOf: PRICES_AS_OF };
  }
}
