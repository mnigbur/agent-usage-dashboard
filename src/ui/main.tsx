import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_FILTERS, fetchJson, refreshTick, type FilterState } from "./api.ts";
import { CloseIcon, compact, cost, duration, label, WarnIcon } from "./charts.tsx";
import { CostTokens, Context, Delegation, Failures, Health, Output, Overview, Sessions, Tools } from "./tabs.tsx";

const TABS = [
  ["overview", "Overview", Overview], ["cost", "Cost & Tokens", CostTokens], ["tools", "Tools", Tools], ["failures", "Failures", Failures],
  ["delegation", "Delegation", Delegation], ["context", "Context", Context], ["output", "Output", Output], ["sessions", "Sessions", Sessions], ["health", "Data Health", Health],
] as const;
const LOOKS: [string, string][] = [["classic", "Classic"], ["cyber", "Cyberpunk"]];

function savedLook(): string {
  try { return localStorage.getItem("dashboard-look") === "classic" ? "classic" : "cyber"; } catch { return "cyber"; }
}
document.documentElement.dataset.theme = savedLook();

const PRESETS: [number, string][] = [[1, "24h"], [7, "7d"], [30, "30d"], [90, "90d"], [0, "All"]];

function ago(ms: number | null): string {
  if (!ms) return "never";
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

function Select({ name, value, values, onChange, display }: { name: string; value: string; values: string[]; onChange: (v: string) => void; display?: (v: string) => string }) {
  return (
    <label className="field">{name}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">All</option>
        {values.map((v) => <option key={v} value={v}>{display ? display(v) : v}</option>)}
      </select>
    </label>
  );
}

function SessionDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const [data, setData] = useState<any>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [transcript, setTranscript] = useState<any>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  useEffect(() => {
    setData(null);
    setTranscript(null);
    fetchJson(`/api/sessions/${encodeURIComponent(id)}`).then(setData);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id]);
  const s = data?.session;
  const timeline = data ? [
    ...data.tools.map((t: any) => ({ ...t, type: "tool" })),
    ...data.events.map((e: any) => ({ ...e, type: "event" })),
  ].sort((a: any, b: any) => a.ts - b.ts).filter((x: any) => !onlyProblems || (x.type === "event" ? x.kind !== "compaction" : x.outcome !== "ok" && x.outcome !== "pending")) : [];
  const time = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-label="Session detail">
        <button className="close" onClick={onClose} aria-label="Close"><CloseIcon /></button>
        {!data ? <p className="note">Loading…</p> : (
          <>
            <h2>{s.title || "Untitled Session"}</h2>
            <div className="tile-note">{s.project}{s.git_branch ? ` · ${s.git_branch}` : ""}</div>
            <div className="meta">
              <div><div className="tile-label">{s.cost_is_estimated ? "Estimated Cost" : "API-Equivalent Cost"}</div><div className="tile-value">{cost(s.cost)}</div></div>
              <div><div className="tile-label">Source, Origin</div><div className="tile-value">{label(s.source)}, {label(s.origin)}</div></div>
              <div><div className="tile-label">Model</div><div className="tile-value">{s.primary_model ?? "–"}</div></div>
              <div><div className="tile-label">Started</div><div className="tile-value">{new Date(s.started_at).toLocaleString("en-GB")}</div></div>
              <div><div className="tile-label">Active time</div><div className="tile-value">{duration(s.active_ms)}</div></div>
              <div><div className="tile-label">Turns, Tool Calls</div><div className="tile-value">{s.turns}, {compact(data.toolTotal)}</div></div>
              <div><div className="tile-label">Peak context</div><div className="tile-value">{compact(s.peak_context)}</div></div>
              <div><div className="tile-label">Subagent Runs</div><div className="tile-value">{data.subagents.length}</div></div>
              {s.thread_title && <div><div className="tile-label">{s.thread_orchestrator === "orca" ? "Orca chat" : "T3 Thread"}</div><div className="tile-value">{s.thread_title}</div></div>}
            </div>
            <div className="section-title">Timeline</div>
            <label className="check"><input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> Problems only</label>
            {(data.toolTotal > data.tools.length || timeline.length > 1500) && <p className="note">Long Session: showing the first {Math.min(timeline.length, 1500).toLocaleString("en-US")} of {data.toolTotal.toLocaleString("en-US")} Tool Calls and events.</p>}
            <ul className="timeline">
              {timeline.slice(0, 1500).map((x: any, i: number) => (
                <li key={i}>
                  <time>{time(x.ts)}</time>
                  <span className={`mark ${x.type === "tool" ? (x.outcome === "ok" ? "" : x.outcome) : "event"}`} />
                  <span>
                    {x.type === "tool" ? <>{x.name}{x.detail ? ` · ${x.detail}` : ""}{x.subagent_id ? " · subagent" : ""}{x.outcome !== "ok" && x.outcome !== "pending" ? ` · ${x.failure_kind ?? x.outcome}${x.exit_code != null ? ` ${x.exit_code}` : ""}` : ""}</> : <>{x.kind.replace("_", " ")}{x.subkind ? ` · ${x.subkind}` : ""}{x.tokens_before ? ` · ${compact(x.tokens_before)} → ${compact(x.tokens_after)}` : ""}</>}
                    {(x.error_text || x.detail && x.type === "event") && <span className="e">{x.error_text ?? x.detail}</span>}
                  </span>
                  <span className="dur">{x.type === "tool" ? duration(x.duration_ms) : ""}</span>
                </li>
              ))}
            </ul>
            <div className="section-title">Transcript</div>
            {transcript ? (
              transcript.available ? (
                <>
                  {transcript.truncated && <p className="note">Showing the first {transcript.messages.length} messages.</p>}
                  {transcript.messages.map((m: any, i: number) => <div className="msg" key={i}><b>{m.role}</b><pre>{m.text}</pre></div>)}
                </>
              ) : <p className="note">The original file is gone, so the full transcript can't be shown.</p>
            ) : s.transcript_available ? (
              <button className="btn" disabled={loadingTranscript} onClick={() => { setLoadingTranscript(true); fetchJson(`/api/sessions/${encodeURIComponent(id)}/transcript`).then(setTranscript).finally(() => setLoadingTranscript(false)); }}>
                {loadingTranscript ? "Reading…" : "Show transcript"}
              </button>
            ) : <p className="note">The original file has been pruned, so only the stored statistics remain.</p>}
            {transcript?.available === undefined && transcript && <p className="note">Could not read the transcript.</p>}
            <p className="note" style={{ marginTop: 10 }}>Read from the original file for this view only. It is not saved.</p>
          </>
        )}
      </aside>
    </>
  );
}

function App() {
  const initial = location.hash.slice(1);
  const [tab, setTab] = useState<string>(TABS.some(([key]) => key === initial) ? initial : "overview");
  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);
  const [options, setOptions] = useState<any>(null);
  const [status, setStatus] = useState<any>(null);
  const [session, setSession] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [tick, setTick] = useState(0);
  const [look, setLook] = useState(savedLook);
  useEffect(() => {
    document.documentElement.dataset.theme = look;
    try { localStorage.setItem("dashboard-look", look); } catch {}
  }, [look]);

  const loadStatus = () => fetchJson("/api/status").then(setStatus);
  useEffect(() => {
    fetchJson("/api/options").then(setOptions);
    loadStatus();
    const timer = setInterval(loadStatus, 15_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { location.hash = tab; }, [tab]);

  // Pick up new data once an import ends.
  const [lastSeen, setLastSeen] = useState<number | null>(null);
  useEffect(() => {
    if (!status?.lastSuccess) return;
    if (lastSeen !== null && status.lastSuccess !== lastSeen) {
      refreshTick.value += 1;
      fetchJson("/api/options").then(setOptions);
      setTick((t) => t + 1);
    }
    setLastSeen(status.lastSuccess);
  }, [status?.lastSuccess]);

  const refresh = async () => {
    await fetchJson("/api/refresh", { method: "POST", headers: { "x-dashboard": "1" } });
    setStatus((s: any) => ({ ...s, importing: true }));
    const poll = setInterval(async () => {
      const next: any = await fetchJson("/api/status");
      setStatus(next);
      if (!next.importing) clearInterval(poll);
    }, 1500);
  };

  const set = <K extends keyof FilterState>(key: K, value: FilterState[K]) => setFilters((f) => ({ ...f, [key]: value }));
  const active = TABS.find(([key]) => key === tab)!;
  const View = active[2] as any;
  const filtered = filters.source || filters.project || filters.model || filters.origin || filters.effort;
  const busy = status?.importing || status?.running;

  return (
    <div className="shell">
      <header className="top">
        <h1>Agent Usage Dashboard</h1>
        <div className="import">
          {status?.lastError && <span className="chip"><WarnIcon />Last import failed</span>}
          {status && <span>{busy ? "Importing…" : `Imported ${ago(status.lastSuccess)}`}</span>}
          <button className="btn" onClick={refresh} disabled={busy}>Refresh now</button>
          <div className="presets" role="group" aria-label="Look">
            {LOOKS.map(([key, name]) => <button key={key} aria-pressed={look === key} onClick={() => setLook(key)}>{name}</button>)}
          </div>
        </div>
      </header>
      <div className="controls">
        <div className="filters">
          <div className="presets" role="group" aria-label="Date range">
            {PRESETS.map(([days, name]) => <button key={days} aria-pressed={filters.days === days} onClick={() => set("days", days)}>{name}</button>)}
          </div>
          {options && <>
            <Select name="Source" value={filters.source} values={options.sources} onChange={(v) => set("source", v)} display={label} />
            <Select name="Project" value={filters.project} values={options.projects} onChange={(v) => set("project", v)} />
            <Select name="Model" value={filters.model} values={options.models} onChange={(v) => set("model", v)} />
            <Select name="Origin" value={filters.origin} values={options.origins} onChange={(v) => set("origin", v)} display={label} />
            <Select name="Effort" value={filters.effort} values={options.efforts} onChange={(v) => set("effort", v)} />
          </>}
          {filtered && <button className="link clear" onClick={() => setFilters((f) => ({ ...DEFAULT_FILTERS, days: f.days }))}>Clear filters</button>}
        </div>
        <nav className="tabs" role="tablist">
          {TABS.map(([key, name]) => <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>{name}</button>)}
        </nav>
      </div>
      <main className={`content ${stale ? "stale" : ""}`} key={tick}>
        <View key={tab} filters={filters} options={options} openSession={setSession} setStale={setStale} />
      </main>
      {session && <SessionDrawer id={session} onClose={() => setSession(null)} />}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
