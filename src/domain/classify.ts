export type ToolCategory = "Shell" | "File Read" | "File Edit" | "Search" | "Web" | "MCP" | "Skill" | "Delegation" | "Other";
export type Outcome = "ok" | "tool_failure" | "denial" | "interruption" | "pending";
export type Origin = "terminal" | "t3" | "orca" | "automation";

const CATEGORY_BY_NAME: Record<string, ToolCategory> = {
  Bash: "Shell", BashOutput: "Shell", KillShell: "Shell", KillBash: "Shell", Monitor: "Shell", commandExecution: "Shell",
  Read: "File Read", NotebookRead: "File Read", LS: "File Read", imageView: "File Read",
  Edit: "File Edit", Write: "File Edit", MultiEdit: "File Edit", NotebookEdit: "File Edit", fileChange: "File Edit",
  Grep: "Search", Glob: "Search",
  WebFetch: "Web", WebSearch: "Web", webSearch: "Web",
  Skill: "Skill",
  Agent: "Delegation", Task: "Delegation", Workflow: "Delegation", SendMessage: "Delegation", collabAgentToolCall: "Delegation",
  // Antigravity CLI
  run_command: "Shell", read_file: "File Read", write_file: "File Edit", edit_file: "File Edit", search_web: "Web",
  invoke_subagent: "Delegation", send_message: "Delegation", manage_subagents: "Delegation", define_subagent: "Delegation",
};

export function toolCategory(name: string): ToolCategory {
  if (name.startsWith("mcp__")) return "MCP";
  return CATEGORY_BY_NAME[name] ?? "Other";
}

export function mcpServer(name: string): string | null {
  return name.startsWith("mcp__") ? (name.split("__")[1] ?? null) : null;
}

const CREDENTIAL_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b[a-f0-9]{40,}\b/gi,
  /([a-z]+:\/\/[^\s:/@]+:)[^\s@/]+(@)/gi,
];
const CREDENTIAL_ASSIGNMENT = /\b([\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization|credential)[\w-]*)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi;

/** Masks anything shaped like a credential, then shortens it. Masking goes first so a cut can't expose part of a secret. */
export function sanitize(text: string | null | undefined, limit = 300): string | null {
  if (!text) return null;
  let out = text.slice(0, 8000);
  for (const pattern of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, (match, ...groups) => {
      if (match.includes("://") && typeof groups[0] === "string" && typeof groups[1] === "string") return `${groups[0]}[masked]${groups[1]}`;
      return "[masked]";
    });
  }
  out = out.replace(CREDENTIAL_ASSIGNMENT, "$1$2[masked]").trim();
  return out.length > limit ? `${out.slice(0, limit - 1)}…` : out;
}

export interface FailureVerdict {
  outcome: Outcome;
  kind: string | null;
  exitCode: number | null;
}

/** Decides what kind of problem a Claude Code tool result was, using structured fields before error text. */
export function classifyClaudeResult(input: {
  toolName: string;
  isError: boolean;
  text: string;
  denialKind?: string | null;
  decision?: string | null;
}): FailureVerdict {
  const { toolName, isError, text, denialKind, decision } = input;
  const none = { exitCode: null };
  if (denialKind === "interrupted") return { outcome: "interruption", kind: "interrupted", ...none };
  const fromHook = /\bhook\b.{0,40}(error|block|denied)|^(Pre|Post)ToolUse/i.test(text);
  if (denialKind || decision === "reject") return { outcome: "denial", kind: fromHook ? "hook" : (denialKind ?? "permission-rule"), ...none };
  if (!isError) return { outcome: "ok", kind: null, ...none };
  if (/^\[Request interrupted/.test(text)) return { outcome: "interruption", kind: "interrupted", ...none };
  if (/doesn't want to (proceed|take this action)|user rejected/i.test(text)) return { outcome: "denial", kind: "user-rejected", ...none };
  if (fromHook) return { outcome: "denial", kind: "hook", ...none };
  if (/^<tool_use_error>Blocked/.test(text)) return { outcome: "denial", kind: "harness-block", ...none };
  const exit = /^Exit code (\d+)/.exec(text);
  if (exit) return { outcome: "tool_failure", kind: "non_zero_exit", exitCode: Number(exit[1]) };
  if (/InputValidationError|Invalid parameters|<tool_use_error>InputValidation/.test(text)) return { outcome: "tool_failure", kind: "validation", ...none };
  if (/File does not exist|File has not been read|modified since read/i.test(text)) return { outcome: "tool_failure", kind: "file_state", ...none };
  if (/^MCP server|MCP error|OrchestratorMcp/.test(text)) return { outcome: "tool_failure", kind: "mcp", ...none };
  if (/timed? ?out/i.test(text)) return { outcome: "tool_failure", kind: "timeout", ...none };
  if (/net::ERR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/.test(text)) return { outcome: "tool_failure", kind: "network", ...none };
  return { outcome: "tool_failure", kind: toolName.startsWith("mcp__") ? "mcp" : "other", ...none };
}

const GIT_RULES: [string, RegExp][] = [
  ["commit", /\bgit\s+(-\S+\s+(\S+\s+)?)*commit\b/],
  ["push", /\bgit\s+(-\S+\s+(\S+\s+)?)*push\b/],
  ["pr_create", /\bgh\s+pr\s+create\b/],
  ["pr_merge", /\bgh\s+pr\s+merge\b/],
];

/** Returns ",commit,push," style markers, so one command line can count as several actions. */
export function gitActions(command: string | undefined | null): string | null {
  if (!command) return null;
  const found = GIT_RULES.filter(([, rule]) => rule.test(command)).map(([name]) => name);
  return found.length ? `,${found.join(",")},` : null;
}

/** The program a shell command ran, with no arguments, so the database never holds the command itself. */
export function commandHead(command: string | undefined | null): string | null {
  if (!command) return null;
  let line = command.trim();
  const wrapped = /^\S*\b(?:ba|z)?sh\s+-l?c\s+(['"]?)([\s\S]*)$/.exec(line);
  if (wrapped) line = (wrapped[2] ?? "").trim();
  for (const segment of line.split(/&&|\|\||;|\n/)) {
    const words = segment.trim().split(/\s+/).filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
    const first = words[0];
    if (!first || first === "cd" || first === "pushd") continue;
    const base = first.split("/").pop()!.replace(/^['"(]+|['")]+$/g, "");
    return /^[\w.+-]{1,32}$/.test(base) ? base : "(complex)";
  }
  return null;
}

export function claudeOrigin(entrypoint: string | null | undefined): Origin {
  if (entrypoint === "cli") return "terminal";
  if (entrypoint === "t3-code") return "t3";
  return "automation";
}

export function codexOrigin(source: string | null | undefined, originator: string | null | undefined): Origin {
  if (originator && /t3/i.test(originator)) return "t3";
  if (source === "cli") return "terminal";
  return "automation";
}
