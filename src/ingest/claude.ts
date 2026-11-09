import { classifyClaudeResult, claudeOrigin, commandHead, gitActions, mcpServer, sanitize, toolCategory } from "../domain/classify.ts";
import { emptyFacts, type EventRow, type ParsedConversation, type ToolRow, type UsageRow } from "./types.ts";

const IDLE_GAP_MS = 5 * 60_000;
const SKIPPED_PREFIXES = ['{"type":"api-request', '{"type":"last-prompt', '{"type":"queue-operation', '{"type":"file-history', '{"type":"atis-latch', '{"type":"tools-used'];

interface PendingTool {
  ts: number;
  name: string;
  input: any;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join(" ");
  return "";
}

function promptKind(content: unknown): "prompt" | "slash" | "skill-run" | "interrupt" | null {
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    if (content.some((part: any) => part?.type === "tool_result")) return null;
    const first = content.find((part: any) => part?.type === "text") as any;
    if (!first) return null;
    text = first.text ?? "";
  } else return null;
  if (text.startsWith("[Request interrupted")) return "interrupt";
  if (text.startsWith("<command-name>")) return "slash";
  if (text.startsWith("<command-message>")) return "skill-run";
  if (text.startsWith("<")) return null;
  return "prompt";
}

function toolDetail(name: string, input: any): string | null {
  if (name === "Bash") return commandHead(input?.command);
  if (name === "Skill") return typeof input?.skill === "string" ? input.skill.slice(0, 80) : null;
  if (name === "Agent" || name === "Task") return typeof input?.subagent_type === "string" ? input.subagent_type.slice(0, 80) : "general-purpose";
  if (name.startsWith("mcp__")) return name.split("__").slice(2).join("__").slice(0, 80) || null;
  return null;
}

/** Reads one Claude Code transcript, either a main Session or a Subagent Run. */
export class ClaudeTranscriptParser {
  private readonly facts = emptyFacts();
  private readonly usage = new Map<string, UsageRow>();
  private readonly stopByMessage = new Map<string, { reason: string; ts: number }>();
  private readonly pending = new Map<string, PendingTool>();
  private readonly tools: ToolRow[] = [];
  private readonly events: EventRow[] = [];
  private readonly prs = new Map<string, ParsedConversation["prs"][number]>();
  private readonly thinkingByMessage = new Map<string, number>();
  private customTitle: string | null = null;
  private aiTitle: string | null = null;
  private lastTs: number | null = null;
  private badLines = 0;

  feed(line: string): void {
    if (line.length === 0 || SKIPPED_PREFIXES.some((prefix) => line.startsWith(prefix))) return;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      this.badLines += 1;
      return;
    }
    if (row === null || typeof row !== "object") return;
    const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (!Number.isNaN(ts)) this.touch(ts, row);
    switch (row.type) {
      case "assistant":
        this.assistant(row, ts);
        break;
      case "user":
        this.user(row, ts);
        break;
      case "system":
        this.system(row, ts);
        break;
      case "cost-state":
        this.costState(row);
        break;
      case "ai-title":
        this.aiTitle = row.aiTitle ?? row.title ?? this.aiTitle;
        break;
      case "custom-title":
        this.customTitle = row.customTitle ?? row.title ?? this.customTitle;
        break;
      case "pr-link":
        if (typeof row.prUrl === "string") {
          const when = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : (this.lastTs ?? 0);
          this.prs.set(row.prUrl, { url: row.prUrl, repository: row.prRepository ?? null, number: row.prNumber ?? null, ts: when });
        }
        break;
    }
  }

  private touch(ts: number, row: any): void {
    const f = this.facts;
    if (f.startedAt === null || ts < f.startedAt) f.startedAt = ts;
    if (f.endedAt === null || ts > f.endedAt) f.endedAt = ts;
    if (this.lastTs !== null) {
      const gap = ts - this.lastTs;
      if (gap > 0 && gap <= IDLE_GAP_MS) f.activeMs += gap;
    }
    this.lastTs = ts;
    if (f.cwd === null && row.cwd) f.cwd = row.cwd;
    if (row.gitBranch && row.gitBranch !== "HEAD") f.gitBranch = row.gitBranch;
    if (row.version) f.version = row.version;
    if (row.entrypoint && f.origin === "automation") f.origin = claudeOrigin(row.entrypoint);
  }

  private assistant(row: any, ts: number): void {
    const message = row.message ?? {};
    const model: string = message.model ?? "unknown";
    if (model === "<synthetic>") {
      if (row.error || row.apiErrorStatus) {
        this.events.push({ ts, kind: "provider_error", subkind: String(row.error ?? row.apiErrorStatus), detail: row.apiErrorStatus ? `HTTP ${row.apiErrorStatus}` : null });
      }
      return;
    }
    this.facts.assistantMessages += 1;
    this.facts.hasReply = true;
    const key = `${row.requestId ?? ""}:${message.id ?? row.uuid}`;
    const u = message.usage;
    if (u) {
      const thinking = u.output_tokens_details?.thinking_tokens ?? 0;
      const effort = typeof row.effort === "string" ? row.effort : null;
      const existing = this.usage.get(key);
      // Every content block repeats the whole message's usage, and output can grow between repeats.
      if (existing) {
        existing.uncachedInput = Math.max(existing.uncachedInput, u.input_tokens ?? 0);
        existing.cacheRead = Math.max(existing.cacheRead, u.cache_read_input_tokens ?? 0);
        existing.cacheWrite = Math.max(existing.cacheWrite, u.cache_creation_input_tokens ?? 0);
        existing.output = Math.max(existing.output, u.output_tokens ?? 0);
        existing.thinking = Math.max(existing.thinking, thinking);
        existing.effort ??= effort;
      } else {
        this.usage.set(key, {
          key: `claude:${key}`, ts, model,
          uncachedInput: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
          output: u.output_tokens ?? 0, thinking, effort,
        });
      }
      const context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (context > this.facts.peakContext) this.facts.peakContext = context;
    }
    if (message.stop_reason) this.stopByMessage.set(key, { reason: message.stop_reason, ts });
    if (!Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (block?.type === "thinking") {
        this.facts.thinkingBlocks += 1;
        if (typeof row.thinkingDurationMs === "number") {
          this.thinkingByMessage.set(key, Math.max(this.thinkingByMessage.get(key) ?? 0, row.thinkingDurationMs));
        }
      } else if (block?.type === "tool_use" && typeof block.id === "string") {
        this.pending.set(block.id, { ts, name: block.name ?? "unknown", input: block.input });
      }
    }
  }

  private user(row: any, ts: number): void {
    const content = row.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string") this.toolResult(row, block, ts);
      }
    }
    if (row.isMeta || row.isCompactSummary) return;
    const kind = promptKind(content);
    if (kind === "interrupt") this.events.push({ ts, kind: "interruption", subkind: row.isSidechain ? "subagent" : "user" });
    // A subagent's first message is written by its parent, so only main-conversation prompts are Turns.
    if (row.isSidechain) return;
    if (kind === "prompt" || kind === "skill-run") this.facts.turns += 1;
    else if (kind === "slash") {
      this.facts.slashCommands += 1;
      const text = typeof content === "string" ? content : "";
      if (!text.includes("local-command")) this.facts.turns += 1;
    }
  }

  private toolResult(row: any, block: any, ts: number): void {
    const call = this.pending.get(block.tool_use_id);
    if (!call) return;
    this.pending.delete(block.tool_use_id);
    const text = resultText(block.content);
    const verdict = classifyClaudeResult({
      toolName: call.name, isError: block.is_error === true, text,
      denialKind: row.toolDenialKind ?? null, decision: row.permissionDecision?.decision ?? null,
    });
    this.tools.push(this.toolRow(block.tool_use_id, call, Math.max(0, ts - call.ts), verdict.outcome, verdict.kind, verdict.exitCode, verdict.outcome === "ok" ? null : sanitize(text)));
  }

  private toolRow(id: string, call: PendingTool, durationMs: number | null, outcome: string, failureKind: string | null, exitCode: number | null, errorText: string | null): ToolRow {
    return {
      id: `claude:${id}`, ts: call.ts, name: call.name, category: toolCategory(call.name), detail: toolDetail(call.name, call.input),
      mcpServer: mcpServer(call.name), durationMs, outcome, failureKind, exitCode, errorText,
      gitActions: call.name === "Bash" ? gitActions(call.input?.command) : null,
    };
  }

  private system(row: any, ts: number): void {
    if (row.subtype === "compact_boundary") {
      const meta = row.compactMetadata ?? {};
      this.events.push({ ts, kind: "compaction", subkind: meta.trigger ?? null, tokensBefore: meta.preTokens ?? null, tokensAfter: meta.postTokens ?? null, durationMs: meta.durationMs ?? null });
    } else if (row.subtype === "api_error") {
      this.events.push({ ts, kind: "provider_error", subkind: "retried_api_error", detail: sanitize(row.error?.message ?? null) });
    } else if (row.subtype === "stop_hook_summary") {
      const durationMs = Array.isArray(row.hookInfos) ? row.hookInfos.reduce((sum: number, hook: any) => sum + (hook?.durationMs ?? 0), 0) : null;
      this.events.push({ ts, kind: "hook", subkind: row.preventedContinuation ? "prevented_continuation" : row.hookErrors?.length ? "hook_error" : "ok", durationMs });
    }
  }

  private costState(row: any): void {
    const f = this.facts;
    // The state is cumulative, so the largest value seen is the session's total.
    if (typeof row.totalCostUSD === "number") f.recordedCost = Math.max(f.recordedCost ?? 0, row.totalCostUSD);
    if (typeof row.totalAPIDuration === "number") f.apiMs = Math.max(f.apiMs ?? 0, row.totalAPIDuration);
    if (typeof row.totalToolDuration === "number") f.toolMs = Math.max(f.toolMs ?? 0, row.totalToolDuration);
    if (typeof row.totalLinesAdded === "number") f.linesAdded = Math.max(f.linesAdded ?? 0, row.totalLinesAdded);
    if (typeof row.totalLinesRemoved === "number") f.linesRemoved = Math.max(f.linesRemoved ?? 0, row.totalLinesRemoved);
  }

  finish(): ParsedConversation {
    for (const [id, call] of this.pending) this.tools.push(this.toolRow(id, call, null, "pending", null, null, null));
    this.facts.title = sanitize(this.customTitle ?? this.aiTitle, 120);
    this.facts.thinkingMs = [...this.thinkingByMessage.values()].reduce((a, b) => a + b, 0);
    const stopReasons = new Map<string, { n: number; ts: number }>();
    for (const { reason, ts } of this.stopByMessage.values()) {
      const entry = stopReasons.get(reason);
      if (entry) entry.n += 1;
      else stopReasons.set(reason, { n: 1, ts });
    }
    return { facts: this.facts, usage: [...this.usage.values()], tools: this.tools, events: this.events, stopReasons, prs: [...this.prs.values()], badLines: this.badLines };
  }
}
