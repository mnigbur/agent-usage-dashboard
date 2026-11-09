import { useState } from "react";
import { Card, compact, cost, DataTable, duration, Empty, Heatmap, heatTable, label, Lines, pct, RankBars, rankTable, Segmented, seriesTable, SortIcon, StackedColumns, Tile, useWidth, type Column } from "./charts.tsx";
import { useApi, type FilterState } from "./api.ts";

type TabProps = { filters: FilterState; openSession: (id: string) => void; options: any; setStale: (s: boolean) => void };
const count = (v: number) => compact(v);
const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "–");
const whenFull = (ms: number | null) => (ms ? new Date(ms).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "–");
const KIND_LABELS: Record<string, string> = {
  non_zero_exit: "Non-Zero Exit", other: "Other error", mcp: "MCP error", timeout: "Timeout", network: "Network", file_state: "File state", validation: "Invalid input",
  "permission-rule": "Permission rule", "user-rejected": "You rejected it", "harness-block": "Blocked by the harness", hook: "Hook", cancelled: "Cancelled",
  rate_limit: "Rate limit", usageLimitExceeded: "Usage limit", serverOverloaded: "Server overloaded", authentication_failed: "Authentication", server_error: "Server error", retried_api_error: "API error, retried",
};
const kindLabel = (n: string) => KIND_LABELS[n] ?? n;

function sessionColumns(): Column[] {
  return [
    { key: "title", title: "Session", format: (v, r) => <span title={r.id}>{v || <em style={{ color: "var(--muted)" }}>untitled</em>}</span> },
    { key: "project", title: "Project" },
    { key: "cost", title: "API-Equiv. Cost", numeric: true, format: cost },
    { key: "started_at", title: "Started", numeric: true, format: when },
  ];
}

export function Overview({ filters, openSession, setStale }: TabProps) {
  const d = useApi<any>("overview", filters, setStale);
  if (!d) return null;
  const t = d.tiles;
  return (
    <div className="grid">
      <section className="card span-4">
        <div className="tile-label">API-Equivalent Cost</div>
        <div className="hero">{cost(t.cost)}</div>
        <div className="tile-note">Includes Estimated Cost for Codex. This is not what you paid.</div>
      </section>
      <Tile span={2} label="Sessions" value={count(t.sessions)} />
      <Tile span={2} label="Turns" value={count(t.turns)} />
      <Tile span={2} label="Tool Calls" value={count(t.calls)} />
      <Tile span={2} label="Tool Failure rate" value={pct(t.calls ? (t.failures / t.calls) * 100 : null)} note={`${count(t.failures)} failed`} />
      <Tile span={3} label="Tokens" value={count(t.tokens)} note="Mostly cache reads" />
      <Tile span={3} label="Active time" value={duration(t.active_ms)} note="Excludes idle gaps over 5 minutes" />
      <Tile span={3} label="Subagent Runs" value={count(t.subagents)} />
      <Tile span={3} label="PRs merged" value={count(t.merged)} />
      <Card span={7} title="Daily API-Equivalent Cost" subtitle="By Source" table={seriesTable(d.days, d.costDaily, cost)}>
        <StackedColumns days={d.days} series={d.costDaily} format={cost} />
      </Card>
      <Card span={5} title="API-Equivalent Cost by Project" subtitle="Top 12" table={rankTable(d.projects, "Project", cost, "API-Equiv. Cost")}>
        <RankBars rows={d.projects} format={cost} />
      </Card>
      <Card span={7} title="Sessions per day" subtitle="By Origin" table={seriesTable(d.days, d.sessionsDaily, count)}>
        <StackedColumns days={d.days} series={d.sessionsDaily} />
      </Card>
      <Card span={5} title="When agents work" subtitle="Tool Calls by weekday and hour, local time" table={heatTable(d.heat)}>
        <Heatmap cells={d.heat} />
      </Card>
    </div>
  );
}

export function CostTokens({ filters, openSession, setStale }: TabProps) {
  const d = useApi<any>("cost", filters, setStale);
  if (!d) return null;
  const t = d.totals;
  const parts = [
    { name: "Uncached input", value: t.uncached, color: "var(--s1)" },
    { name: "Cache read", value: t.cache_read, color: "var(--s2)", darkText: true },
    { name: "Cache write", value: t.cache_write, color: "var(--s3)" },
    { name: "Output", value: t.output, color: "var(--s4)" },
  ];
  const modelColumns: Column[] = [
    { key: "name", title: "Model", format: (v, r) => (r.unpriced ? `${v} (no price)` : v) },
    { key: "value", title: "API-Equiv. Cost", numeric: true, format: cost },
    { key: "uncached", title: "Uncached input", numeric: true, format: count },
    { key: "cache_read", title: "Cache read", numeric: true, format: count },
    { key: "cache_write", title: "Cache write", numeric: true, format: count },
    { key: "output", title: "Output", numeric: true, format: count },
    { key: "thinking", title: "of which thinking", numeric: true, format: count },
  ];
  return (
    <div className="grid">
      <Tile label="API-Equivalent Cost" value={cost(t.cost)} note={`${cost(t.estimated_cost)} of this is Estimated Cost`} />
      <Tile label="Subagent Run share" value={pct(t.cost ? (t.subagent_cost / t.cost) * 100 : null)} note={cost(t.subagent_cost)} />
      <Tile label="Output tokens" value={count(t.output)} note={`${pct(t.output ? (t.thinking / t.output) * 100 : null)} thinking`} />
      <Tile label="Cache read tokens" value={count(t.cache_read)} note="Usually billed well below input" />
      <Card span={12} title="Daily API-Equivalent Cost by model" table={seriesTable(d.days, d.costByModel, cost)}>
        <StackedColumns days={d.days} series={d.costByModel} format={cost} order={d.order} />
      </Card>
      <Card span={7} title="Running total of API-Equivalent Cost" subtitle="Cumulative across this period" table={seriesTable(d.days, d.cumulative, cost)}>
        <Lines days={d.days} series={d.cumulative} format={cost} />
      </Card>
      <Card span={5} title="How much a Session costs" subtitle="Number of Sessions in each cost range" table={{ columns: [{ key: "name", title: "API-Equivalent Cost" }, { key: "value", title: "Sessions", numeric: true, format: count }, { key: "total", title: "Combined cost", numeric: true, format: cost }], rows: d.costHistogram }}>
        <RankBars rows={d.costHistogram} />
      </Card>
      <Card span={8} title="Daily output tokens by model" table={seriesTable(d.days, d.outputByModel, count)}>
        <StackedColumns days={d.days} series={d.outputByModel} order={d.order} />
      </Card>
      <Card span={4} title="API-Equivalent Cost by Origin" table={rankTable(d.origins, "Origin", cost, "API-Equiv. Cost")}>
        <RankBars rows={d.origins} format={cost} />
      </Card>
      <Card span={6} title="Where tokens go" subtitle="Share of all tokens in this period" table={rankTable(parts, "Token type", count, "Tokens")}>
        <Segmented parts={parts} />
      </Card>
      <Card span={6} title="Cache read share of input" subtitle="Daily; higher is cheaper" table={seriesTable(d.days, d.cacheDaily, pct)}>
        <Lines days={d.days} series={d.cacheDaily} max={100} />
      </Card>
      <Card span={12} title="Models"><DataTable columns={modelColumns} rows={d.models} /></Card>
      <Card span={6} title="API-Equivalent Cost by Project" subtitle="Top 15" table={rankTable(d.projects, "Project", cost, "API-Equiv. Cost")}><RankBars rows={d.projects} format={cost} /></Card>
      <Card span={6} title="Costliest Sessions"><DataTable columns={sessionColumns()} rows={d.costliest} onRow={(r) => openSession(r.id)} /></Card>
    </div>
  );
}

export function Tools({ filters, setStale }: TabProps) {
  const d = useApi<any>("tools", filters, setStale);
  if (!d) return null;
  const columns: Column[] = [
    { key: "name", title: "Tool" }, { key: "category", title: "Tool Category" },
    { key: "calls", title: "Calls", numeric: true, format: count },
    { key: "failures", title: "Failures", numeric: true, format: count },
    { key: "rate", title: "Rate", numeric: true, format: (_, r) => pct((r.failures / r.calls) * 100) },
    { key: "denials", title: "Denials", numeric: true, format: count },
    { key: "p50", title: "p50", numeric: true, format: duration },
    { key: "p95", title: "p95", numeric: true, format: duration },
  ];
  return (
    <div className="grid">
      <Card span={8} title="Tool Calls per day" subtitle="By Tool Category" table={seriesTable(d.days, d.daily, count)}>
        <StackedColumns days={d.days} series={d.daily} />
      </Card>
      <Card span={4} title="Tool Categories" table={rankTable(d.categories, "Tool Category", count, "Calls")}><RankBars rows={d.categories} /></Card>
      <Card span={6} title="Shell programs" subtitle="The program run, without its arguments" table={rankTable(d.commands, "Program", count, "Calls")}><RankBars rows={d.commands} /></Card>
      <Card span={6} title="How long Tool Calls take" table={rankTable(d.histogram, "Duration", count, "Calls")}><RankBars rows={d.histogram} /></Card>
      <Card span={6} title="Time spent in tools" subtitle="Total run time by Tool Category" table={rankTable(d.timeByCategory, "Tool Category", duration, "Total time")}><RankBars rows={d.timeByCategory} format={duration} /></Card>
      <Card span={6} title="Tool Calls per Session" subtitle="Sessions with at least one Tool Call" table={rankTable(d.callsPerSession, "Tool Calls", count, "Sessions")}><RankBars rows={d.callsPerSession} /></Card>
      <Card span={12} title="Every tool" subtitle="Sorted by calls"><div style={{ maxHeight: 520, overflowY: "auto" }}><DataTable columns={columns} rows={d.table} /></div></Card>
    </div>
  );
}

export function Failures({ filters, openSession, setStale }: TabProps) {
  const [hideExits, setHideExits] = useState(false);
  const d = useApi<any>(`failures${hideExits ? "?hideExits=1" : ""}`, filters, setStale);
  if (!d) return null;
  const c = d.counts;
  const toolColumns: Column[] = [
    { key: "name", title: "Tool" }, { key: "calls", title: "Calls", numeric: true, format: count },
    { key: "failures", title: "Failures", numeric: true, format: count }, { key: "rate", title: "Rate", numeric: true, format: pct },
  ];
  const recent: Column[] = [
    { key: "ts", title: "When", format: (v) => <span className="nowrap">{when(v)}</span> }, { key: "name", title: "Tool" }, { key: "project", title: "Project" },
    { key: "failure_kind", title: "Kind", format: (v, r) => `${kindLabel(v ?? r.outcome)}${r.exit_code != null ? ` ${r.exit_code}` : ""}` },
    { key: "error_text", title: "Message (shortened, credentials masked)", format: (v) => <div className="err">{v}</div> },
  ];
  return (
    <div>
      <label className="check"><input type="checkbox" checked={hideExits} onChange={(e) => setHideExits(e.target.checked)} /> Hide Non-Zero Exits, such as grep finding nothing ({count(c.exits)} in this view)</label>
      <div className="grid">
        <Tile span={2} label="Tool Failures" value={count(c.tool_failure)} note={`${pct(c.calls ? (c.tool_failure / c.calls) * 100 : null)} of calls`} />
        <Tile span={2} label="Denials" value={count(c.denial)} />
        <Tile span={2} label="Interruptions" value={count(c.interruption + c.tool_interruption)} />
        <Tile span={3} label="Provider Errors" value={count(c.provider_error)} />
        <Tile span={3} label="Turn Failures" value={count(c.turn_failure)} note="Claude Code only when run through T3" />
        <Card span={8} title="Problems per day" table={seriesTable(d.days, d.daily, count)}><StackedColumns days={d.days} series={d.daily} /></Card>
        <Card span={4} title="Tool Failure kinds" chip="Approximate" subtitle="Claude kinds come from error text" table={rankTable(d.kinds, "Kind", count, "Count")}><RankBars rows={d.kinds} nameLabel={kindLabel} /></Card>
        <Card span={6} title="Tool Failure rate" subtitle="Daily, share of all Tool Calls" table={seriesTable(d.days, d.rate, pct)}><Lines days={d.days} series={d.rate} /></Card>
        <Card span={3} title="Denials by cause" chip="Hooks approx." table={rankTable(d.denials, "Cause", count, "Count")}><RankBars rows={d.denials} nameLabel={kindLabel} /></Card>
        <Card span={3} title="Provider Errors" table={rankTable(d.providers, "Kind", count, "Count")}><RankBars rows={d.providers} nameLabel={kindLabel} /></Card>
        <Card span={4} title="Failure rate by Tool Category" subtitle="At least 20 calls" table={rankTable(d.rateByCategory, "Tool Category", pct, "Rate")}><RankBars rows={d.rateByCategory} format={pct} /></Card>
        <Card span={4} title="Failure rate by Project" subtitle="At least 50 calls, highest first" table={rankTable(d.rateByProject, "Project", pct, "Rate")}><RankBars rows={d.rateByProject} format={pct} /></Card>
        <Card span={4} title="Failure rate by model" subtitle="Each Session's main model, at least 50 calls" table={rankTable(d.rateByModel, "Model", pct, "Rate")}><RankBars rows={d.rateByModel} format={pct} /></Card>
        <Card span={6} title="When tools fail" subtitle="Tool Failures by weekday and hour, local time" table={heatTable(d.heat)}><Heatmap cells={d.heat} unit="Tool Failures" /></Card>
        <Card span={6} title="Tools that fail most" subtitle="At least 10 calls"><DataTable columns={toolColumns} rows={d.tools} /></Card>
        <Card span={12} title="Exit codes" table={rankTable(d.exitCodes, "Exit code", count, "Count")}><RankBars rows={d.exitCodes} /></Card>
        <Card span={12} title="Latest problems"><div style={{ maxHeight: 460, overflowY: "auto" }}><DataTable columns={recent} rows={d.recent} onRow={(r) => openSession(r.session_id)} /></div></Card>
      </div>
    </div>
  );
}

export function Delegation({ filters, openSession, setStale }: TabProps) {
  const d = useApi<any>("delegation", filters, setStale);
  if (!d) return null;
  const t = d.totals;
  const total = d.cost.main + d.cost.sub;
  const mcp: Column[] = [
    { key: "name", title: "MCP server" }, { key: "value", title: "Calls", numeric: true, format: count },
    { key: "failures", title: "Failures", numeric: true, format: count }, { key: "rate", title: "Rate", numeric: true, format: pct }, { key: "avg_ms", title: "Avg time", numeric: true, format: duration },
  ];
  const heavy: Column[] = [...sessionColumns().slice(0, 2), { key: "runs", title: "Subagent Runs", numeric: true, format: count }, { key: "cost", title: "API-Equiv. Cost", numeric: true, format: cost }];
  return (
    <div className="grid">
      <Tile label="Subagent Runs" value={count(t.runs)} note={`${count(t.workflow)} from workflows`} />
      <Tile label="Sessions that delegated" value={count(t.sessions)} />
      <Tile label="Failed runs" value={count(t.failed)} note="Where an outcome was recorded" />
      <Tile label="Share of cost" value={pct(total ? (d.cost.sub / total) * 100 : null)} note={`${cost(d.cost.sub)} of ${cost(total)}`} />
      <Card span={8} title="Subagent Runs per day" table={seriesTable(d.days, d.runsDaily, count)}><StackedColumns days={d.days} series={d.runsDaily} /></Card>
      <Card span={4} title="API-Equivalent Cost by agent type" subtitle="Top 12" table={rankTable(d.costByType, "Type", cost, "API-Equiv. Cost")}><RankBars rows={d.costByType} format={cost} /></Card>
      <Card span={6} title="Agent types" table={rankTable(d.types, "Type", count, "Runs")}><RankBars rows={d.types} /></Card>
      <Card span={3} title="Run outcomes" table={rankTable(d.outcomes, "Outcome", count, "Runs")}><RankBars rows={d.outcomes} /></Card>
      <Card span={3} title="T3 subagent status" subtitle="Date filter only" table={rankTable(d.t3Status, "Status", count, "Runs")}><RankBars rows={d.t3Status} /></Card>
      <Card span={3} title="Orca worker status" subtitle="Date filter only" table={rankTable(d.orcaStatus ?? [], "Status", count, "Workers")}><RankBars rows={d.orcaStatus ?? []} /></Card>
      <Card span={6} title="Skills" chip="Claude Code only" table={rankTable(d.skills, "Skill", count, "Calls")}><RankBars rows={d.skills} /></Card>
      <Card span={6} title="MCP servers"><DataTable columns={mcp} rows={d.mcp} /></Card>
      <Card span={8} title="Sessions with the most Subagent Runs"><DataTable columns={heavy} rows={d.heaviest} onRow={(r) => openSession(r.id)} /></Card>
      <Card span={4} title="Stop hooks" chip="Claude Code only">
        <div className="tile-label">Times run</div><div className="tile-value">{count(d.hooks.runs)}</div>
        <div className="tile-label" style={{ marginTop: 10 }}>Time spent</div><div className="tile-value">{duration(d.hooks.ms)}</div>
        <div className="tile-label" style={{ marginTop: 10 }}>Stopped the agent</div><div className="tile-value">{count(d.hooks.prevented)}</div>
      </Card>
    </div>
  );
}

export function Context({ filters, setStale }: TabProps) {
  const d = useApi<any>("context", filters, setStale);
  if (!d) return null;
  const c = d.compaction;
  return (
    <div className="grid">
      <Tile label="Compactions" value={count(c.n)} note={`In ${count(c.sessions)} Sessions`} />
      <Tile label="Average compaction" value={c.before ? `${compact(c.before)} → ${compact(c.after)}` : "–"} note="Tokens before and after, Claude Code only" />
      <Tile label="Thinking time" value={duration(d.thinking.ms)} note={`${count(d.thinking.blocks)} thinking blocks`} />
      <Tile label="Slash commands" value={count(d.thinking.slash)} note="Claude Code only" />
      <Card span={7} title="Thinking tokens by Effort" subtitle="Daily" table={seriesTable(d.days, d.effortDaily, count)}><StackedColumns days={d.days} series={d.effortDaily} /></Card>
      <Card span={5} title="Effort breakdown" subtitle="Effort and thinking are linked, but harder tasks often get higher Effort">
        <DataTable columns={[
          { key: "name", title: "Effort" }, { key: "requests", title: "Requests", numeric: true, format: count }, { key: "output", title: "Output", numeric: true, format: count },
          { key: "thinking", title: "Thinking", numeric: true, format: count }, { key: "share", title: "Share", numeric: true, format: pct }, { key: "cost", title: "API-Equiv. Cost", numeric: true, format: cost },
        ]} rows={d.efforts} />
      </Card>
      <Card span={6} title="Largest context each day" subtitle="The biggest Session started that day" table={seriesTable(d.days, d.peakDaily, count)}><Lines days={d.days} series={d.peakDaily} format={count} /></Card>
      <Card span={6} title="Active hours per day" subtitle="By Source, placed on the day each Session started" table={seriesTable(d.days, d.activeDaily, (v: number) => `${v.toFixed(1)}h`)}><StackedColumns days={d.days} series={d.activeDaily} format={(v: number) => `${v.toFixed(1)}h`} /></Card>
      <Card span={6} title="Largest context reached per Session" table={rankTable(d.peakHistogram, "Context tokens", count, "Sessions")}><RankBars rows={d.peakHistogram} /></Card>
      <Card span={6} title="Stop reasons" chip="Claude Code only" table={rankTable(d.stops, "Reason", count, "Messages")}><RankBars rows={d.stops} /></Card>
      <Card span={6} title="Thinking share of output tokens" table={seriesTable(d.days, d.thinkingDaily, pct)}><Lines days={d.days} series={d.thinkingDaily} /></Card>
      <Card span={6} title="Compactions per day" table={seriesTable(d.days, d.compactDaily, count)}><StackedColumns days={d.days} series={d.compactDaily} /></Card>
      <Card span={4} title="Active time per Session" table={rankTable(d.durationHistogram, "Active time", count, "Sessions")}><RankBars rows={d.durationHistogram} /></Card>
      <Card span={4} title="Turns per Session" table={rankTable(d.turnHistogram, "Turns", count, "Sessions")}><RankBars rows={d.turnHistogram} /></Card>
      <Card span={4} title="CLI versions" table={rankTable(d.versions, "Version", count, "Sessions")}><RankBars rows={d.versions} /></Card>
    </div>
  );
}

export function Output({ filters, setStale }: TabProps) {
  const d = useApi<any>("output", filters, setStale);
  if (!d) return null;
  const projectColumns: Column[] = [
    { key: "name", title: "Project" }, { key: "value", title: "Added", numeric: true, format: count },
    { key: "removed", title: "Removed", numeric: true, format: count }, { key: "sessions", title: "Sessions", numeric: true, format: count },
  ];
  return (
    <div className="grid">
      <Tile span={2} label="Lines added" value={count(d.lines.added)} />
      <Tile span={2} label="Lines removed" value={count(d.lines.removed)} />
      <Tile span={2} label="Commits" value={count(d.git.commits)} note="Commands run" />
      <Tile span={2} label="Pushes" value={count(d.git.pushes)} note="Commands run" />
      <Tile span={2} label="PRs created" value={count(d.git.pr_create)} note="Commands run" />
      <Tile span={2} label="PRs merged" value={count(d.git.pr_merge)} note="Commands run" />
      <Card span={8} title="Lines changed per day" subtitle="Placed on the day each Session started" table={seriesTable(d.days, d.linesDaily, count)} chip="Session totals"><StackedColumns days={d.days} series={d.linesDaily} /></Card>
      <Card span={4} title="Linked PRs by state" table={rankTable(d.prs, "State", count, "PRs")}><RankBars rows={d.prs} /></Card>
      <Card span={6} title="Merged PRs per day" table={seriesTable(d.days, d.mergedDaily, count)}><StackedColumns days={d.days} series={d.mergedDaily} /></Card>
      <Card span={3} title="API-Equivalent Cost per merged PR" subtitle="Project spend over its merged PRs, at least 3" table={rankTable(d.costPerPr, "Project", cost, "Per PR")}><RankBars rows={d.costPerPr} format={cost} /></Card>
      <Card span={3} title="API-Equivalent Cost per 1K lines added" subtitle="Projects with at least 1K lines" table={rankTable(d.costPerKLines, "Project", cost, "Per 1K lines")}><RankBars rows={d.costPerKLines} format={cost} /></Card>
      <Card span={6} title="Commits per day" chip="From command text" table={seriesTable(d.days, d.commitsDaily, count)}><StackedColumns days={d.days} series={d.commitsDaily} /></Card>
      <Card span={6} title="PRs by repository" table={rankTable(d.prRepos, "Repository", count, "PRs")}><RankBars rows={d.prRepos} /></Card>
      <Card span={12} title="Lines by Project"><DataTable columns={projectColumns} rows={d.byProject} /></Card>
    </div>
  );
}

export function Sessions({ filters, openSession, setStale }: TabProps) {
  const [sort, setSort] = useState("started");
  const [dir, setDir] = useState("desc");
  const [page, setPage] = useState(0);
  const d = useApi<any>(`sessions?sort=${sort}&dir=${dir}&page=${page}`, filters, setStale);
  if (!d) return null;
  const header = (key: string | null, title: string, numeric = false) => (
    <th key={title} className={`${numeric ? "n" : ""} ${key ? "sortable" : ""}`} aria-sort={sort === key ? (dir === "asc" ? "ascending" : "descending") : undefined}
      onClick={key ? () => { if (sort === key) setDir(dir === "asc" ? "desc" : "asc"); else { setSort(key); setDir("desc"); } setPage(0); } : undefined}>
      {title}{sort === key && <SortIcon ascending={dir === "asc"} />}
    </th>
  );
  const pages = Math.ceil(d.total / d.size);
  return (
    <section className="card">
      {d.rows.length === 0 ? <Empty /> : (
        <div className="table-wrap">
          <table className="sessions-table">
            <thead><tr>
              {header(null, "Session")}{header(null, "Project")}{header(null, "Source")}{header(null, "Origin")}{header(null, "Model")}
              {header("started", "Started", true)}{header("active", "Active", true)}{header("turns", "Turns", true)}{header("tools", "Tools", true)}{header("failures", "Failures", true)}{header("subagents", "Subagents", true)}{header("peak", "Peak ctx", true)}{header("cost", "API-Equiv. Cost", true)}
            </tr></thead>
            <tbody>
              {d.rows.map((r: any) => (
                <tr key={r.id} className="row-click" onClick={() => openSession(r.id)}>
                  <td className="clip fill" title={r.title ?? ""}>{r.title || <em style={{ color: "var(--muted)" }}>untitled</em>}</td>
                  <td className="clip project" title={r.project}>{r.project}</td>
                  <td className="nowrap">{label(r.source)}</td><td className="nowrap">{r.origin === "automation" ? "Automation" : label(r.origin)}</td><td className="nowrap">{r.primary_model}</td>
                  <td className="n">{when(r.started_at)}</td><td className="n">{duration(r.active_ms)}</td><td className="n">{count(r.turns)}</td><td className="n">{count(r.tools)}</td><td className="n">{count(r.failures)}</td><td className="n">{count(r.subagents)}</td><td className="n">{compact(r.peak_context)}</td>
                  <td className="n">{r.cost_is_estimated ? "~" : ""}{cost(r.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="pager">
        <button className="btn" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
        <span>Page {page + 1} of {Math.max(1, pages)}, {d.total.toLocaleString("en-US")} Sessions. ~ marks Estimated Cost.</span>
        <button className="btn" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </section>
  );
}

export function Health({ setStale, filters }: TabProps) {
  const d = useApi<any>("health", filters, setStale);
  if (!d) return null;
  const share = (n: number, of: number) => (of ? `${pct((n / of) * 100)}` : "–");
  const sourceColumns: Column[] = [
    { key: "source", title: "Source", format: label },
    { key: "sessions", title: "Sessions", numeric: true, format: count },
    { key: "replied", title: "With a reply", numeric: true, format: count },
    { key: "subagents", title: "Subagent Runs", numeric: true, format: count },
    { key: "first", title: "Earliest", numeric: true, format: whenFull },
    { key: "last", title: "Latest", numeric: true, format: whenFull },
    { key: "missing", title: "Original pruned", numeric: true, format: count },
  ];
  const coverageRows = [
    ...d.perSource.map((s: any) => ({ source: s.source, metric: "Recorded cost (rest is Estimated)", value: share(s.recorded_cost, s.sessions) })),
    ...d.perSource.map((s: any) => ({ source: s.source, metric: "Git branch", value: share(s.branch, s.sessions) })),
    ...d.perSource.map((s: any) => ({ source: s.source, metric: "Lines changed", value: share(s.lines, s.sessions) })),
    ...d.perSource.map((s: any) => ({ source: s.source, metric: "Linked to a T3 Thread (needed for Claude Turn Failures)", value: share(s.linked, s.sessions) })),
    ...d.perSource.map((s: any) => ({ source: s.source, metric: "Linked to an Orca chat", value: share(s.orca_linked, s.sessions) })),
    ...d.effort.map((e: any) => ({ source: e.source, metric: "Effort setting on model requests", value: share(e.known, e.n) })),
    ...d.tools.map((t: any) => ({ source: t.source, metric: "Tool Call duration", value: share(t.timed, t.calls) })),
    ...d.tools.map((t: any) => ({ source: t.source, metric: "Tool Failures without a specific kind", value: share(t.unclassified, t.failures) })),
  ];
  const coverage: Column[] = [{ key: "source", title: "Source", format: label }, { key: "metric", title: "Field" }, { key: "value", title: "Coverage", numeric: true }];
  const runs: Column[] = [
    { key: "started_at", title: "Started", format: whenFull },
    { key: "ok", title: "Result", format: (v, r) => (v === 1 ? "OK" : v === 0 ? `Failed: ${r.error}` : "Running") },
    { key: "files_seen", title: "Files seen", numeric: true, format: count },
    { key: "files_changed", title: "Changed", numeric: true, format: count },
    { key: "finished_at", title: "Took", numeric: true, format: (v, r) => (v ? duration(v - r.started_at) : "–") },
  ];
  return (
    <div className="grid">
      <Card span={12} title="Sources"><DataTable columns={sourceColumns} rows={d.perSource} /></Card>
      <Card span={7} title="Coverage" subtitle="How much of each field exists"><DataTable columns={coverage} rows={coverageRows} /></Card>
      <div className="span-5" style={{ display: "grid", gap: 12, alignContent: "start" }}>
        <Card span={12} title="Models with no price" subtitle={`Their Estimated Cost is $0. Prices as of ${d.pricesAsOf}.`}>
          <DataTable columns={[{ key: "model", title: "Model" }, { key: "output", title: "Output tokens", numeric: true, format: count }]} rows={d.unpriced} />
        </Card>
        <Card span={12} title="Import issues">
          <DataTable columns={[{ key: "source", title: "Where" }, { key: "issue", title: "Issue" }, { key: "n", title: "Count", numeric: true, format: count }]} rows={d.issues} />
        </Card>
        <Card span={12} title="Pull requests">
          <p className="note">{count(d.prs.total)} known, {count(d.prs.unlinked)} not tied to an imported Session, {count(d.prs.no_state)} with no merge state (only T3 records it; Orca records only that a PR was opened).</p>
        </Card>
      </div>
      <Card span={12} title="Recent imports"><DataTable columns={runs} rows={d.runs} /></Card>
    </div>
  );
}
