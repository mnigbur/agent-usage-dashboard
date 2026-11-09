export interface UsageRow {
  key: string;
  ts: number;
  model: string;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking: number;
  effort: string | null;
}

export interface ToolRow {
  id: string;
  ts: number;
  name: string;
  category: string;
  detail: string | null;
  mcpServer: string | null;
  durationMs: number | null;
  outcome: string;
  failureKind: string | null;
  exitCode: number | null;
  errorText: string | null;
  gitActions: string | null;
}

export interface EventRow {
  ts: number;
  kind: "interruption" | "provider_error" | "turn_failure" | "compaction" | "hook";
  subkind: string | null;
  detail?: string | null;
  tokensBefore?: number | null;
  tokensAfter?: number | null;
  durationMs?: number | null;
}

export interface SessionFacts {
  title: string | null;
  cwd: string | null;
  gitBranch: string | null;
  origin: string;
  version: string | null;
  startedAt: number | null;
  endedAt: number | null;
  activeMs: number;
  turns: number;
  slashCommands: number;
  assistantMessages: number;
  hasReply: boolean;
  thinkingBlocks: number;
  thinkingMs: number;
  peakContext: number;
  recordedCost: number | null;
  apiMs: number | null;
  toolMs: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
}

export interface ParsedConversation {
  facts: SessionFacts;
  usage: UsageRow[];
  tools: ToolRow[];
  events: EventRow[];
  stopReasons: Map<string, { n: number; ts: number }>;
  prs: { url: string; repository: string | null; number: number | null; ts: number }[];
  badLines: number;
}

export function emptyFacts(): SessionFacts {
  return {
    title: null, cwd: null, gitBranch: null, origin: "automation", version: null, startedAt: null, endedAt: null, activeMs: 0,
    turns: 0, slashCommands: 0, assistantMessages: 0, hasReply: false, thinkingBlocks: 0, thinkingMs: 0, peakContext: 0,
    recordedCost: null, apiMs: null, toolMs: null, linesAdded: null, linesRemoved: null,
  };
}
