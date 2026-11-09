import { commandHead, gitActions, mcpServer, sanitize, toolCategory } from "../domain/classify.ts";
import type { EventRow, ToolRow, UsageRow } from "./types.ts";

export interface RolloutFacts {
  parentThreadId: string | null;
  originator: string | null;
  startedAt: number | null;
  endedAt: number | null;
  peakContext: number;
  usage: UsageRow[];
  badLines: number;
}

const TOKEN_FIELDS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"] as const;

/** Reads a Codex rollout. Codex reports running totals, so usage rows are the differences between them. */
export class RolloutParser {
  private readonly out: RolloutFacts = { parentThreadId: null, originator: null, startedAt: null, endedAt: null, peakContext: 0, usage: [], badLines: 0 };
  private sawMeta = false;
  private model = "unknown";
  private effort: string | null = null;
  private previous: Record<string, number> = {};
  private n = 0;

  constructor(private readonly threadId: string, fallbackModel: string | null) {
    if (fallbackModel) this.model = fallbackModel;
  }

  feed(line: string): void {
    if (line.length === 0) return;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      this.out.badLines += 1;
      return;
    }
    const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (!Number.isNaN(ts)) {
      if (this.out.startedAt === null || ts < this.out.startedAt) this.out.startedAt = ts;
      if (this.out.endedAt === null || ts > this.out.endedAt) this.out.endedAt = ts;
    }
    const payload = row.payload ?? {};
    // Forked rollouts carry extra metadata lines describing their ancestors; only the first describes this thread.
    if (row.type === "session_meta" && !this.sawMeta) {
      this.sawMeta = true;
      this.out.parentThreadId = payload.parent_thread_id ?? null;
      this.out.originator = payload.originator ?? null;
    } else if (row.type === "turn_context") {
      if (payload.model) this.model = payload.model;
      this.effort = typeof payload.effort === "string" ? payload.effort : null;
    } else if (row.type === "event_msg" && payload.type === "token_count") {
      this.tokens(payload.info, ts);
    }
  }

  private tokens(info: any, ts: number): void {
    const total = info?.total_token_usage;
    if (!total) return;
    const delta: Record<string, number> = {};
    let any = false;
    for (const field of TOKEN_FIELDS) {
      const value = total[field] ?? 0;
      delta[field] = Math.max(0, value - (this.previous[field] ?? 0));
      if (delta[field]! > 0) any = true;
      this.previous[field] = Math.max(this.previous[field] ?? 0, value);
    }
    const last = info.last_token_usage;
    if (last && typeof last.input_tokens === "number" && last.input_tokens > this.out.peakContext) this.out.peakContext = last.input_tokens;
    if (!any) return;
    this.n += 1;
    const cached = delta.cached_input_tokens ?? 0;
    this.out.usage.push({
      key: `codex:${this.threadId}:${this.n}`, ts, model: this.model,
      // Codex counts cached tokens inside its input figure.
      uncachedInput: Math.max(0, (delta.input_tokens ?? 0) - cached),
      cacheRead: cached, cacheWrite: delta.cache_write_input_tokens ?? 0, output: delta.output_tokens ?? 0, thinking: delta.reasoning_output_tokens ?? 0, effort: this.effort,
    });
  }

  finish(): RolloutFacts {
    return this.out;
  }
}

export interface CodexItem {
  item_id: string;
  item_type: string;
  created_at_ms: number;
  started_at_ms: number | null;
  completed_at_ms: number | null;
  item_json: string;
}

export interface ItemSummary {
  tools: ToolRow[];
  turns: number;
  assistantMessages: number;
  thinkingBlocks: number;
  compactions: EventRow[];
  linesAdded: number;
  linesRemoved: number;
}

function outcomeFor(status: unknown): { outcome: string } {
  if (status === "declined" || status === "rejected") return { outcome: "denial" };
  if (status === "failed") return { outcome: "tool_failure" };
  if (status === "inProgress" || status === "in_progress") return { outcome: "pending" };
  return { outcome: "ok" };
}

function tailText(text: unknown): string | null {
  if (typeof text !== "string" || !text) return null;
  // Command errors are usually printed last.
  return text.length > 2000 ? text.slice(-2000) : text;
}

/** Turns a Codex thread's stored items into Tool Calls and turn-level counts. */
export function summarizeCodexItems(threadId: string, items: Iterable<CodexItem>): ItemSummary {
  const out: ItemSummary = { tools: [], turns: 0, assistantMessages: 0, thinkingBlocks: 0, compactions: [], linesAdded: 0, linesRemoved: 0 };
  for (const item of items) {
    const ts = item.started_at_ms ?? item.created_at_ms;
    switch (item.item_type) {
      case "userMessage":
        out.turns += 1;
        continue;
      case "agentMessage":
        out.assistantMessages += 1;
        continue;
      case "reasoning":
        out.thinkingBlocks += 1;
        continue;
      case "contextCompaction":
        out.compactions.push({ ts, kind: "compaction", subkind: null });
        continue;
    }
    if (!["commandExecution", "mcpToolCall", "fileChange", "webSearch", "imageView", "collabAgentToolCall", "imageGeneration"].includes(item.item_type)) continue;
    const o = JSON.parse(item.item_json);
    let name = item.item_type;
    let detail: string | null = null;
    let failureKind: string | null = null;
    let exitCode: number | null = null;
    let errorText: string | null = null;
    let git: string | null = null;
    const { outcome } = outcomeFor(o.status);
    if (item.item_type === "commandExecution") {
      detail = commandHead(o.command);
      git = gitActions(o.command);
      exitCode = typeof o.exitCode === "number" && o.exitCode !== 0 ? o.exitCode : null;
      if (outcome === "tool_failure") {
        failureKind = exitCode !== null ? "non_zero_exit" : "other";
        errorText = sanitize(tailText(o.aggregatedOutput));
      }
    } else if (item.item_type === "mcpToolCall") {
      name = `mcp__${o.server}__${o.tool}`;
      detail = typeof o.tool === "string" ? o.tool.slice(0, 80) : null;
      if (outcome === "tool_failure") {
        failureKind = "mcp";
        errorText = sanitize(o.error?.message);
      }
    } else if (item.item_type === "fileChange") {
      for (const change of o.changes ?? []) {
        for (const diffLine of String(change.diff ?? "").split("\n")) {
          if (diffLine.startsWith("+") && !diffLine.startsWith("+++")) out.linesAdded += 1;
          else if (diffLine.startsWith("-") && !diffLine.startsWith("---")) out.linesRemoved += 1;
        }
      }
      if (outcome === "tool_failure") failureKind = "other";
    } else if (item.item_type === "collabAgentToolCall") {
      detail = typeof o.tool === "string" ? o.tool.slice(0, 80) : null;
      if (outcome === "tool_failure") failureKind = "other";
    } else if (outcome === "tool_failure") failureKind = "other";
    const durationMs = typeof o.durationMs === "number" ? o.durationMs : item.started_at_ms && item.completed_at_ms ? Math.max(0, item.completed_at_ms - item.started_at_ms) : null;
    out.tools.push({
      id: `codex:${threadId}:${item.item_id}`, ts, name, category: toolCategory(name), detail, mcpServer: mcpServer(name), durationMs,
      outcome, failureKind: outcome === "denial" ? "user-rejected" : failureKind, exitCode, errorText, gitActions: git,
    });
  }
  return out;
}

/** Follows parent links to the thread at the top of a delegation tree. */
export function rootThread(id: string, parents: ReadonlyMap<string, string | null>): string {
  let current = id;
  const seen = new Set<string>();
  for (;;) {
    const parent = parents.get(current);
    if (!parent || seen.has(parent) || !parents.has(parent)) return current;
    seen.add(current);
    current = parent;
  }
}
