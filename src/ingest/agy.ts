import { commandHead, gitActions, sanitize, toolCategory } from "../domain/classify.ts";
import { int, message, str, stringMap, timestamp, tryDecode, type ProtoMessage } from "./protobuf.ts";
import { emptyFacts, type EventRow, type ParsedConversation, type ToolRow, type UsageRow } from "./types.ts";

/**
 * Antigravity CLI (agy) keeps one SQLite database per conversation, with protobuf rows and no published schema.
 * The field numbers below were read off real conversations (agy with Gemini 4 Neon, November 2026), not from a schema,
 * so a new agy version may move them: unreadable rows are counted as parse issues rather than guessed at.
 */
export const STEP = { userInput: 14, modelResponse: 15, providerError: 17, compaction: 23, toolCall: 132 } as const;
const STATUS = { done: 3, pending: 4, cancelled: 6, failed: 7 } as const;
const IDLE_GAP_MS = 5 * 60_000;

export interface AgyStepRow {
  idx: number;
  step_type: number;
  status: number;
  metadata: Uint8Array | null;
  error_details: Uint8Array | null;
  step_payload: Uint8Array | null;
}

export interface AgyGenRow {
  idx: number;
  data: Uint8Array | null;
}

/** "Gemini 4 Neon (High)" → model "gemini-4-neon", Effort "high". */
export function agyModel(raw: string | null, display: string | null): { model: string; effort: string | null } {
  const match = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(display ?? "");
  const effort = match ? match[2]!.trim().toLowerCase() : null;
  const model = raw || (match?.[1] ?? display ?? "").trim().toLowerCase().replace(/\s+/g, "-") || "unknown";
  return { model, effort };
}

function parseArgs(json: string | null): any {
  if (!json) return {};
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}

function toolFailureKind(name: string, text: string): string {
  if (name.startsWith("mcp__")) return "mcp";
  if (/timed? ?out/i.test(text)) return "timeout";
  if (/no such file|does not exist|not found/i.test(text) && /file/i.test(name)) return "file_state";
  if (/invalid (argument|parameter)|validation/i.test(text)) return "validation";
  return "other";
}

function toolRow(conversationId: string, step: AgyStepRow, meta: ProtoMessage | null, payload: ProtoMessage | null): ToolRow | null {
  const call = message(meta, 4);
  const rawName = str(call, 2);
  if (!rawName) return null;
  const args = parseArgs(str(call, 3));
  const name = rawName === "call_mcp_tool" && args.ServerName ? `mcp__${args.ServerName}__${args.ToolName ?? "unknown"}` : rawName;
  const started = timestamp(meta, 6) ?? timestamp(meta, 1);
  const ended = timestamp(meta, 8);
  const command = rawName === "run_command" ? (args.CommandLine as string | undefined) : undefined;
  let detail: string | null = null;
  if (command) detail = commandHead(command);
  else if (name.startsWith("mcp__")) detail = String(args.ToolName ?? "").slice(0, 80) || null;
  else if (rawName === "invoke_subagent") detail = typeof args.TypeName === "string" ? args.TypeName.slice(0, 80) : null;

  let outcome = "ok";
  let failureKind: string | null = null;
  let exitCode: number | null = null;
  let errorText: string | null = null;
  if (step.status === STATUS.failed) {
    const error = tryDecode(step.error_details);
    const text = str(error, 2) ?? str(error, 3) ?? "";
    outcome = "tool_failure";
    failureKind = toolFailureKind(name, text);
    errorText = sanitize(text);
  } else if (step.status === STATUS.cancelled) {
    outcome = "interruption";
    failureKind = "cancelled";
  } else if (step.status !== STATUS.done) {
    outcome = "pending";
  } else if (command) {
    const result = str(message(payload, 140, 2), 1) ?? "";
    const exit = /Command exited with code (-?\d+)/.exec(result);
    if (exit && exit[1] !== "0") {
      exitCode = Number(exit[1]);
      outcome = "tool_failure";
      failureKind = "non_zero_exit";
    }
  }
  return {
    id: `agy:${conversationId}:${str(call, 1) ?? step.idx}`,
    ts: started ?? 0,
    name,
    category: toolCategory(name),
    detail,
    mcpServer: name.startsWith("mcp__") ? (args.ServerName ?? null) : null,
    durationMs: started !== null && ended !== null && ended >= started ? ended - started : null,
    outcome,
    failureKind,
    exitCode,
    errorText,
    gitActions: gitActions(command),
  };
}

/** Reads one Antigravity conversation database's rows into the facts shared by every Source. */
export function parseAgyConversation(conversationId: string, steps: AgyStepRow[], gens: AgyGenRow[]): ParsedConversation {
  const facts = emptyFacts();
  const tools: ToolRow[] = [];
  const events: EventRow[] = [];
  const usage: UsageRow[] = [];
  const stamps: number[] = [];
  const responseTs = new Map<string, number>();
  const stepTs = new Map<number, number>();
  let badLines = 0;

  for (const step of steps) {
    const meta = tryDecode(step.metadata);
    if (!meta) {
      badLines += 1;
      continue;
    }
    const ts = timestamp(meta, 1);
    const end = timestamp(meta, 8);
    if (ts !== null) {
      stamps.push(ts);
      stepTs.set(step.idx, ts);
    }
    if (end !== null) stamps.push(end);
    const responseId = str(message(meta, 9), 7);
    if (responseId && ts !== null) responseTs.set(responseId, end ?? ts);

    if (step.step_type === STEP.userInput) {
      const text = str(message(tryDecode(step.step_payload), 19), 2)?.trim() ?? "";
      if (text.startsWith("/")) facts.slashCommands += 1;
      else facts.turns += 1;
      if (!facts.title && text && !text.startsWith("/")) facts.title = sanitize(text, 120);
    } else if (step.step_type === STEP.modelResponse) {
      facts.assistantMessages += 1;
    } else if (step.step_type === STEP.toolCall) {
      const tool = toolRow(conversationId, step, meta, tryDecode(step.step_payload));
      if (tool) tools.push(tool);
    } else if (step.step_type === STEP.providerError) {
      const error = message(tryDecode(step.step_payload), 24, 3);
      const status = /^([A-Z_]+) \(code/.exec(str(error, 2) ?? "")?.[1];
      const code = int(error, 7);
      events.push({ ts: ts ?? 0, kind: "provider_error", subkind: status ?? (code ? `http_${code}` : "unknown"), detail: sanitize(str(error, 1)) });
    } else if (step.step_type === STEP.compaction) {
      events.push({ ts: ts ?? 0, kind: "compaction", subkind: "auto" });
    }
  }

  for (const gen of gens) {
    const g = message(tryDecode(gen.data), 1);
    const u = message(g, 4);
    if (!u) {
      badLines += 1;
      continue;
    }
    const { model, effort } = agyModel(str(g, 19), str(g, 21));
    const responseId = str(u, 7);
    const lastStep = Number(stringMap(g, 20).last_step_index ?? NaN);
    const ts = (responseId ? responseTs.get(responseId) : undefined) ?? stepTs.get(lastStep + 1) ?? stepTs.get(lastStep) ?? Math.max(0, ...stamps);
    const row: UsageRow = {
      key: `agy:${conversationId}:${gen.idx}`,
      ts,
      model,
      uncachedInput: int(u, 2) ?? 0,
      cacheRead: int(u, 5) ?? 0,
      cacheWrite: 0,
      output: int(u, 3) ?? 0,
      thinking: int(u, 9) ?? 0,
      effort,
    };
    usage.push(row);
    if (row.thinking > 0) facts.thinkingBlocks += 1;
    const context = row.uncachedInput + row.cacheRead;
    if (context > facts.peakContext) facts.peakContext = context;
  }

  stamps.sort((a, b) => a - b);
  if (stamps.length) {
    facts.startedAt = stamps[0]!;
    facts.endedAt = stamps[stamps.length - 1]!;
  }
  for (let i = 1; i < stamps.length; i++) {
    const gap = stamps[i]! - stamps[i - 1]!;
    if (gap > 0 && gap <= IDLE_GAP_MS) facts.activeMs += gap;
  }
  facts.hasReply = facts.assistantMessages > 0 || usage.length > 0;
  return { facts, usage, tools, events, stopReasons: new Map(), prs: [], badLines };
}

/** Builds display messages from the same rows, for the on-demand transcript. Nothing here is stored. */
export function agyTranscriptMessages(steps: AgyStepRow[]): { role: "user" | "assistant" | "tool"; ts: number | null; text: string }[] {
  const out: { role: "user" | "assistant" | "tool"; ts: number | null; text: string }[] = [];
  for (const step of steps) {
    const meta = tryDecode(step.metadata);
    const ts = timestamp(meta, 1);
    if (step.step_type === STEP.userInput) {
      const text = str(message(tryDecode(step.step_payload), 19), 2);
      if (text) out.push({ role: "user", ts, text });
    } else if (step.step_type === STEP.modelResponse) {
      const text = str(message(tryDecode(step.step_payload), 20), 1);
      if (text) out.push({ role: "assistant", ts, text });
    } else if (step.step_type === STEP.toolCall) {
      const call = message(meta, 4);
      if (call) out.push({ role: "tool", ts, text: `${str(call, 2)}: ${str(call, 3) ?? ""}` });
    }
  }
  return out;
}
