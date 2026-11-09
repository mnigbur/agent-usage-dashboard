import { existsSync } from "node:fs";
import { openReadOnly } from "../db.ts";
import { agyTranscriptMessages, type AgyStepRow } from "../ingest/agy.ts";

export interface TranscriptMessage {
  role: "user" | "assistant" | "tool";
  ts: number | null;
  text: string;
}

const MAX_MESSAGES = 1500;
const MAX_TEXT = 4000;

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…(shortened)` : text;
}

function claudeMessages(row: any): TranscriptMessage[] {
  if ((row.type !== "user" && row.type !== "assistant") || row.isMeta) return [];
  const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : null;
  const content = row.message?.content;
  if (typeof content === "string") return [{ role: row.type, ts, text: clip(content) }];
  if (!Array.isArray(content)) return [];
  const out: TranscriptMessage[] = [];
  for (const block of content) {
    if (block?.type === "text" && block.text) out.push({ role: row.type, ts, text: clip(block.text) });
    else if (block?.type === "tool_use") out.push({ role: "tool", ts, text: clip(`${block.name}: ${JSON.stringify(block.input)}`) });
  }
  return out;
}

function codexMessages(row: any): TranscriptMessage[] {
  const p = row.payload;
  if (row.type !== "response_item" || !p) return [];
  const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : null;
  if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
    const text = (p.content ?? []).map((part: any) => part.text ?? "").join("\n");
    return text ? [{ role: p.role, ts, text: clip(text) }] : [];
  }
  if (p.type === "function_call" || p.type === "custom_tool_call") return [{ role: "tool", ts, text: clip(`${p.name}: ${p.arguments ?? p.input ?? ""}`) }];
  return [];
}

/** Reads a transcript for display only. Nothing here is stored. */
export async function readTranscript(path: string, source: "claude" | "codex" | "agy") {
  if (!existsSync(path)) return { available: false, truncated: false, messages: [] as TranscriptMessage[] };
  if (source === "agy") {
    const db = openReadOnly(path);
    try {
      const steps = db.query<AgyStepRow, []>("SELECT idx,step_type,status,metadata,NULL AS error_details,step_payload FROM steps ORDER BY idx").all();
      const all = agyTranscriptMessages(steps).map((m) => ({ ...m, text: clip(m.text) }));
      return { available: true, truncated: all.length > MAX_MESSAGES, messages: all.slice(0, MAX_MESSAGES) };
    } finally {
      db.close();
    }
  }
  const text = await Bun.file(path).text();
  const messages: TranscriptMessage[] = [];
  const convert = source === "codex" ? codexMessages : claudeMessages;
  for (const line of text.split("\n")) {
    if (!line || line.startsWith('{"type":"api-request')) continue;
    try {
      messages.push(...convert(JSON.parse(line)));
    } catch {
      continue;
    }
    if (messages.length >= MAX_MESSAGES) return { available: true, truncated: true, messages };
  }
  return { available: true, truncated: false, messages };
}
