import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export const cost = (v: number | null | undefined) => (v == null ? "–" : v >= 1000 ? `$${Math.round(v).toLocaleString("en-US")}` : `$${v >= 100 ? v.toFixed(0) : v.toFixed(2)}`);
export function compact(v: number | null | undefined): string {
  if (v == null) return "–";
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  return Math.round(v).toLocaleString("en-US");
}
export const pct = (v: number | null | undefined) => (v == null ? "–" : `${v.toFixed(v < 10 ? 1 : 0)}%`);
export function duration(ms: number | null | undefined): string {
  if (ms == null) return "–";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}
const shortDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

const SLOTS = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)", "var(--s6)", "var(--s7)", "var(--s8)"];
const FIXED: Record<string, string> = {
  claude: SLOTS[0]!, codex: SLOTS[1]!, agy: SLOTS[2]!,
  t3: SLOTS[0]!, terminal: SLOTS[1]!, automation: SLOTS[2]!, orca: SLOTS[3]!,
  Shell: SLOTS[0]!, MCP: SLOTS[1]!, "File Read": SLOTS[2]!, "File Edit": SLOTS[3]!, Search: SLOTS[4]!, Web: SLOTS[5]!, Skill: SLOTS[6]!, Delegation: SLOTS[7]!,
  "Tool Failure": SLOTS[0]!, Denial: SLOTS[1]!, Interruption: SLOTS[2]!, "Provider Error": SLOTS[3]!, "Turn Failure": SLOTS[4]!,
  Added: SLOTS[0]!, Removed: SLOTS[1]!,
  Subagent: SLOTS[0]!, Workflow: SLOTS[1]!,
  low: SLOTS[0]!, medium: SLOTS[1]!, high: SLOTS[2]!, xhigh: SLOTS[3]!, "not recorded": "var(--other)",
};
/** Colour belongs to the entity, so filtering never repaints a series. */
export function colorOf(name: string, order?: string[]): string {
  if (order) {
    const index = order.indexOf(name);
    if (index >= 0) return SLOTS[index]!;
    return "var(--other)";
  }
  return FIXED[name] ?? (name === "Other" ? "var(--other)" : SLOTS[0]!);
}

export type Series = { name: string; values: number[] };
const LABELS: Record<string, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity CLI", t3: "T3 Code", orca: "Orca", terminal: "Terminal", automation: "SDK or automation" };
export const label = (name: string) => LABELS[name] ?? name;

export function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough) ?? rough;
  const ticks: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Number(v.toFixed(6)));
  return ticks;
}

export function Legend({ names, order }: { names: string[]; order?: string[] }) {
  if (names.length < 2) return null;
  return <div className="legend">{names.map((n) => <span key={n}><i style={{ background: colorOf(n, order) }} />{label(n)}</span>)}</div>;
}

const HEIGHT = 210;
const M = { l: 46, r: 8, t: 8, b: 24 };

function Tip({ x, width, day, rows, format, order }: { x: number; width: number; day: string; rows: { name: string; v: number }[]; format: (v: number) => string; order?: string[] }) {
  const right = x > width - 180;
  return (
    <div className="tip" style={{ top: 10, ...(right ? { right: width - x + 12 } : { left: x + 12 }) }}>
      <b>{shortDay(day)}</b>
      {rows.map((r) => <div key={r.name}><span>{rows.length > 1 && <i style={{ background: colorOf(r.name, order) }} />}{label(r.name)}</span><span>{format(r.v)}</span></div>)}
    </div>
  );
}

function XLabels({ days, x, step }: { days: string[]; x: (i: number) => number; step: number }) {
  return <>{days.map((day, i) => (i % step === 0 ? <text key={day} x={x(i)} y={HEIGHT - 6} textAnchor="middle">{shortDay(day)}</text> : null))}</>;
}

export function StackedColumns({ days, series, format = compact, order }: { days: string[]; series: Series[]; format?: (v: number) => string; order?: string[] }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  if (!series.length) return <Empty />;
  const totals = days.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const ticks = niceTicks(Math.max(...totals));
  const top = ticks.at(-1)!;
  const plotW = Math.max(40, width - M.l - M.r);
  const plotH = HEIGHT - M.t - M.b;
  const band = plotW / days.length;
  const barW = Math.min(24, Math.max(2, band - 2));
  const y = (v: number) => M.t + plotH * (1 - v / top);
  const cx = (i: number) => M.l + band * (i + 0.5);
  const labelStep = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(plotW / 70))));
  return (
    <div className="chart" ref={ref} onMouseLeave={() => setHover(null)}>
      <Legend names={series.map((s) => s.name)} order={order} />
      <div style={{ position: "relative" }}>
        <svg height={HEIGHT} role="img" aria-label="Column chart; use the Table button for values">
          {ticks.map((t) => <g key={t}><line x1={M.l} x2={width - M.r} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--axis)" : "var(--grid)"} /><text x={M.l - 6} y={y(t) + 4} textAnchor="end">{format(t)}</text></g>)}
                    {hover !== null && <rect x={cx(hover) - band / 2} y={M.t} width={band} height={plotH} fill="var(--wash)" />}
          {days.map((day, i) => {
            let base = 0;
            const visible = series.filter((s) => (s.values[i] ?? 0) > 0);
            return (
              <g key={day}>
                {visible.map((s, index) => {
                  const v = s.values[i]!;
                  const y0 = y(base);
                  const y1 = y(base + v);
                  base += v;
                  const isTop = index === visible.length - 1;
                  const h = Math.max(1, y0 - y1 - (isTop ? 0 : 2));
                  const x = cx(i) - barW / 2;
                  const r = isTop ? Math.min(4, barW / 2, h) : 0;
                  return <path key={s.name} fill={colorOf(s.name, order)} d={`M${x},${y0} v${-(h - r)} q0,${-r} ${r},${-r} h${barW - 2 * r} q${r},0 ${r},${r} v${h - r} z`} transform={isTop ? undefined : "translate(0,-1)"} />;
                })}
              </g>
            );
          })}
          <XLabels days={days} x={cx} step={labelStep} />
          {days.map((day, i) => <rect key={day} x={cx(i) - band / 2} y={0} width={band} height={HEIGHT} fill="transparent" onMouseEnter={() => setHover(i)} />)}
        </svg>
        {hover !== null && <Tip x={cx(hover)} width={width} day={days[hover]!} order={order} format={format} rows={[...series.filter((s) => (s.values[hover] ?? 0) !== 0).map((s) => ({ name: s.name, v: s.values[hover]! }))].reverse()} />}
      </div>
    </div>
  );
}

/** Lines drawn only across days that have a value, so an idle day isn't shown as a drop to zero. */
export function Lines({ days, series, format = pct, max }: { days: string[]; series: Series[]; format?: (v: number) => string; max?: number }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  if (!series.length) return <Empty />;
  const peak = Math.max(...series.flatMap((s) => s.values));
  const ticks = niceTicks(max ?? peak);
  const top = ticks.at(-1)!;
  const plotW = Math.max(40, width - M.l - M.r);
  const plotH = HEIGHT - M.t - M.b;
  const x = (i: number) => M.l + (days.length > 1 ? (plotW * i) / (days.length - 1) : plotW / 2);
  const y = (v: number) => M.t + plotH * (1 - v / top);
  const labelStep = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(plotW / 70))));
  return (
    <div className="chart" ref={ref} onMouseLeave={() => setHover(null)}>
      <Legend names={series.map((s) => s.name)} />
      <div style={{ position: "relative" }}>
        <svg height={HEIGHT} role="img" aria-label="Line chart; use the Table button for values"
          onMouseMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const i = Math.round(((event.clientX - box.left - M.l) / plotW) * (days.length - 1));
            setHover(Math.max(0, Math.min(days.length - 1, i)));
          }}>
          {ticks.map((t) => <g key={t}><line x1={M.l} x2={width - M.r} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--axis)" : "var(--grid)"} /><text x={M.l - 6} y={y(t) + 4} textAnchor="end">{format(t)}</text></g>)}
          {series.map((s) => {
            const points = s.values.map((v, i) => (v > 0 ? `${x(i)},${y(v)}` : null)).filter(Boolean);
            const lastIndex = s.values.findLastIndex((v) => v > 0);
            return (
              <g key={s.name}>
                <polyline fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" points={points.join(" ")} />
                {lastIndex >= 0 && <circle cx={x(lastIndex)} cy={y(s.values[lastIndex]!)} r={4} fill="var(--accent)" stroke="var(--surface)" strokeWidth={2} />}
              </g>
            );
          })}
          {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={M.t} y2={M.t + plotH} stroke="var(--axis)" />}
          <XLabels days={days} x={x} step={labelStep} />
        </svg>
        {hover !== null && <Tip x={x(hover)} width={width} day={days[hover]!} format={format} rows={series.filter((s) => s.values[hover]! > 0).map((s) => ({ name: s.name, v: s.values[hover]! }))} />}
      </div>
    </div>
  );
}

export type RankRow = { name: string; value: number; [key: string]: any };
export function RankBars({ rows, format = compact, nameLabel }: { rows: RankRow[]; format?: (v: number) => string; nameLabel?: (n: string) => string }) {
  if (!rows.length) return <Empty />;
  const top = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div className="rank">
      {rows.map((r) => (
        <div key={r.name} style={{ display: "contents" }}>
          <span className="name" title={r.name}>{(nameLabel ?? label)(r.name ?? "(none)")}</span>
          <span className="track"><span className="bar" style={{ width: `${(r.value / top) * 100}%` }} /></span>
          <span className="val">{format(r.value)}</span>
        </div>
      ))}
    </div>
  );
}

export function Segmented({ parts, format = compact }: { parts: { name: string; value: number; color: string; darkText?: boolean }[]; format?: (v: number) => string }) {
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  if (total <= 0) return <Empty />;
  const shown = parts.filter((p) => p.value > 0);
  return (
    <div>
      <div className="seg" role="img" aria-label={shown.map((p) => `${p.name} ${format(p.value)}`).join(", ")}>
        {shown.map((p) => {
          const share = p.value / total;
          return <div key={p.name} className={p.darkText ? "dark-text" : ""} title={`${p.name}: ${format(p.value)} (${pct(share * 100)})`} style={{ flex: `${share} 1 0`, background: p.color }}>{share > 0.09 ? pct(share * 100) : ""}</div>;
        })}
      </div>
      <div className="legend">{shown.map((p) => <span key={p.name}><i style={{ background: p.color }} />{p.name}</span>)}</div>
    </div>
  );
}

const DAYS_OF_WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEK = [1, 2, 3, 4, 5, 6, 0];

export function heatTable(cells: { dow: number; hour: number; n: number }[]): TableData {
  const lookup = new Map(cells.map((c) => [`${c.dow}:${c.hour}`, c.n]));
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return {
    columns: [{ key: "day", title: "Day" }, ...hours.map((h) => ({ key: `h${h}`, title: String(h).padStart(2, "0"), numeric: true, format: compact }))],
    rows: WEEK.map((dow) => ({ day: DAYS_OF_WEEK[dow], ...Object.fromEntries(hours.map((h) => [`h${h}`, lookup.get(`${dow}:${h}`) ?? 0])) })),
  };
}

export function Heatmap({ cells, unit = "Tool Calls" }: { cells: { dow: number; hour: number; n: number }[]; unit?: string }) {
  const [tip, setTip] = useState<string | null>(null);
  const lookup = new Map(cells.map((c) => [`${c.dow}:${c.hour}`, c.n]));
  const max = Math.max(1, ...cells.map((c) => c.n));
  const step = (n: number) => (n === 0 ? 0 : Math.max(1, Math.ceil(Math.sqrt(n / max) * 7)));
  return (
    <div onMouseLeave={() => setTip(null)}>
      <div className="heat">
        <span />
        {Array.from({ length: 24 }, (_, h) => <span key={h} className="h">{h % 3 === 0 ? h : ""}</span>)}
        {WEEK.map((dow) => (
          <div key={dow} style={{ display: "contents" }}>
            <span>{DAYS_OF_WEEK[dow]}</span>
            {Array.from({ length: 24 }, (_, hour) => {
              const n = lookup.get(`${dow}:${hour}`) ?? 0;
              return <div key={hour} className="cell" style={{ background: `var(--seq-${step(n)})` }} onMouseEnter={() => setTip(`${DAYS_OF_WEEK[dow]} ${hour}:00, ${n.toLocaleString("en-US")} ${unit}`)} />;
            })}
          </div>
        ))}
      </div>
      <div className="scale">
        <span style={{ marginRight: "auto", color: "var(--ink-2)" }}>{tip ?? "Hover a cell for its count"}</span>
        fewer {[1, 2, 3, 4, 5, 6, 7].map((i) => <i key={i} style={{ background: `var(--seq-${i})` }} />)} more
      </div>
    </div>
  );
}

export function Tile({ label: name, value, note, span = 3 }: { label: string; value: ReactNode; note?: ReactNode; span?: number }) {
  return (
    <div className={`card span-${span}`}>
      <div className="tile-label">{name}</div>
      <div className="tile-value">{value}</div>
      {note && <div className="tile-note">{note}</div>}
    </div>
  );
}

export function Empty() {
  return <div className="empty">Nothing recorded for these filters</div>;
}

export type Column = { key: string; title: string; numeric?: boolean; format?: (v: any, row: any) => ReactNode };
export function DataTable({ columns, rows, onRow }: { columns: Column[]; rows: any[]; onRow?: (row: any) => void }) {
  if (!rows.length) return <Empty />;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr>{columns.map((c) => <th key={c.key} className={c.numeric ? "n" : ""}>{c.title}</th>)}</tr></thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className={onRow ? "row-click" : ""} onClick={onRow ? () => onRow(row) : undefined}>
              {columns.map((c) => <td key={c.key} className={c.numeric ? "n" : ""}>{c.format ? c.format(row[c.key], row) : row[c.key]}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export type TableData = { columns: Column[]; rows: any[] };
export function seriesTable(days: string[], series: Series[], format: (v: number) => string): TableData {
  return {
    columns: [{ key: "day", title: "Day" }, ...series.map((s) => ({ key: s.name, title: label(s.name), numeric: true, format }))],
    rows: days.map((day, i) => ({ day, ...Object.fromEntries(series.map((s) => [s.name, s.values[i] ?? 0])) })).reverse(),
  };
}
export function rankTable(rows: RankRow[], title: string, format: (v: number) => string, heading = "Value"): TableData {
  return { columns: [{ key: "name", title, format: (v) => label(v ?? "(none)") }, { key: "value", title: heading, numeric: true, format }], rows };
}

export function WarnIcon() {
  return <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.3 11 10.5H1Z M6 4.6V7.4 M6 8.7V9" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

export function SortIcon({ ascending }: { ascending: boolean }) {
  return <svg className="sort" width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"><path d={ascending ? "M5 8.5V1.5M2 4.5l3-3 3 3" : "M5 1.5v7M2 5.5l3 3 3-3"} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

export function CloseIcon() {
  return <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 2l10 10M12 2 2 12" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>;
}

export function Chip({ children }: { children: ReactNode }) {
  return <span className="chip" role="note"><WarnIcon />{children}</span>;
}

export function Card({ title, subtitle, span = 6, chip, table, children }: { title: string; subtitle?: string; span?: number; chip?: ReactNode; table?: TableData; children: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <section className={`card span-${span}`}>
      <div className="card-head">
        <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
        <div className="card-tools">
          {chip && <Chip>{chip}</Chip>}
          {table && <button className="toggle" onClick={() => setAsTable(!asTable)}>{asTable ? "Chart" : "Table"}</button>}
        </div>
      </div>
      {asTable && table ? <DataTable columns={table.columns} rows={table.rows} /> : children}
    </section>
  );
}
