import { describe, expect, test } from "bun:test";
import { agyModel, parseAgyConversation } from "../src/ingest/agy.ts";
import { orcaTime, parseOrcaRecord } from "../src/ingest/orca.ts";
import { classifyClaudeResult, codexOrigin, commandHead, gitActions, sanitize, toolCategory } from "../src/domain/classify.ts";
import { estimateCost } from "../src/domain/pricing.ts";
import { ClaudeTranscriptParser } from "../src/ingest/claude.ts";
import { rootThread, RolloutParser, summarizeCodexItems } from "../src/ingest/codex.ts";
import { ProjectResolver, type GitProbe } from "../src/ingest/projects.ts";
import { ProjectNames } from "../src/domain/project-names.ts";
import { mergeSettings, readProjectFolders } from "../src/config.ts";

const T = "2026-11-01T10:00:00.000Z";
const later = (seconds: number) => new Date(Date.parse(T) + seconds * 1000).toISOString();

function assistantRow(content: any[], usage: any, extra: any = {}) {
  return JSON.stringify({ type: "assistant", timestamp: T, requestId: "r1", message: { id: "m1", model: "claude-opus-5-5", usage, content }, ...extra });
}

describe("Claude usage", () => {
  test("a message repeated per content block counts once, at its largest output", () => {
    const p = new ClaudeTranscriptParser();
    p.feed(assistantRow([{ type: "text", text: "a" }], { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 2 }));
    p.feed(assistantRow([{ type: "text", text: "b" }], { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 40, output_tokens_details: { thinking_tokens: 7 } }));
    const { usage, facts } = p.finish();
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ uncachedInput: 5, cacheRead: 100, cacheWrite: 10, output: 40, thinking: 7 });
    expect(facts.peakContext).toBe(115);
  });

  test("a request keeps its Effort", () => {
    const p = new ClaudeTranscriptParser();
    p.feed(assistantRow([{ type: "text", text: "a" }], { input_tokens: 1, output_tokens: 1 }));
    p.feed(assistantRow([{ type: "text", text: "b" }], { input_tokens: 1, output_tokens: 2 }, { effort: "xhigh" }));
    expect(p.finish().usage[0]!.effort).toBe("xhigh");
  });

  test("API error placeholders are Provider Errors, not usage or replies", () => {
    const p = new ClaudeTranscriptParser();
    p.feed(JSON.stringify({ type: "assistant", timestamp: T, error: "rate_limit", apiErrorStatus: 429, message: { model: "<synthetic>", content: [] } }));
    const r = p.finish();
    expect(r.usage).toHaveLength(0);
    expect(r.facts.hasReply).toBe(false);
    expect(r.events[0]).toMatchObject({ kind: "provider_error", subkind: "rate_limit" });
  });

  test("the recorded cost is the largest cumulative value", () => {
    const p = new ClaudeTranscriptParser();
    p.feed(JSON.stringify({ type: "cost-state", totalCostUSD: 1.5 }));
    p.feed(JSON.stringify({ type: "cost-state", totalCostUSD: 2.5 }));
    p.feed(JSON.stringify({ type: "cost-state", totalCostUSD: 2.0 }));
    expect(p.finish().facts.recordedCost).toBe(2.5);
  });

  test("tool calls pair with results and measure duration", () => {
    const p = new ClaudeTranscriptParser();
    p.feed(assistantRow([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cd x && git commit -m hi && git push" } }], { input_tokens: 1, output_tokens: 1 }));
    p.feed(JSON.stringify({ type: "user", timestamp: later(3), message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Exit code 2\nboom" }] } }));
    const [tool] = p.finish().tools;
    expect(tool).toMatchObject({ category: "Shell", detail: "git", durationMs: 3000, outcome: "tool_failure", failureKind: "non_zero_exit", exitCode: 2, gitActions: ",commit,push," });
  });

  test("a tool with no result stays pending", () => {
    const p = new ClaudeTranscriptParser();
    p.feed(assistantRow([{ type: "tool_use", id: "t1", name: "Read", input: {} }], { input_tokens: 1, output_tokens: 1 }));
    expect(p.finish().tools[0]).toMatchObject({ outcome: "pending", durationMs: null });
  });

  test("only real prompts count as Turns", () => {
    const p = new ClaudeTranscriptParser();
    const user = (content: any, extra: any = {}) => p.feed(JSON.stringify({ type: "user", timestamp: T, message: { content }, ...extra }));
    user("do something");
    user([{ type: "text", text: "with a picture" }, { type: "image" }]);
    user("injected", { isMeta: true });
    user("<task-notification>x</task-notification>");
    user([{ type: "text", text: "[Request interrupted by user]" }]);
    user([{ type: "tool_result", tool_use_id: "none", content: "x" }]);
    const r = p.finish();
    expect(r.facts.turns).toBe(2);
    expect(r.events.filter((e) => e.kind === "interruption")).toHaveLength(1);
  });

  test("active time ignores long idle gaps", () => {
    const p = new ClaudeTranscriptParser();
    for (const seconds of [0, 60, 3600, 3660]) p.feed(JSON.stringify({ type: "attachment", timestamp: later(seconds) }));
    const { facts } = p.finish();
    expect(facts.activeMs).toBe(120_000);
    expect(facts.endedAt! - facts.startedAt!).toBe(3_660_000);
  });
});

describe("classification", () => {
  const base = { toolName: "Bash", isError: true, text: "" };
  test("structured denial fields outrank error text", () => {
    expect(classifyClaudeResult({ ...base, text: "Exit code 1", denialKind: "user-rejected" }).outcome).toBe("denial");
    expect(classifyClaudeResult({ ...base, isError: false, decision: "reject" }).outcome).toBe("denial");
    expect(classifyClaudeResult({ ...base, denialKind: "interrupted" }).outcome).toBe("interruption");
    expect(classifyClaudeResult({ ...base, text: "PreToolUse:Bash hook error: x", decision: "reject" }).kind).toBe("hook");
  });
  test("hook blocks are Denials and non-zero exits keep their code", () => {
    expect(classifyClaudeResult({ ...base, text: "PreToolUse:Bash hook error: nope" })).toMatchObject({ outcome: "denial", kind: "hook" });
    expect(classifyClaudeResult({ ...base, text: "Exit code 1\n" })).toMatchObject({ outcome: "tool_failure", kind: "non_zero_exit", exitCode: 1 });
  });
  test("successful results are ok", () => {
    expect(classifyClaudeResult({ ...base, isError: false, text: "Exit code 1" }).outcome).toBe("ok");
  });
  test("tool categories", () => {
    expect(toolCategory("Bash")).toBe("Shell");
    expect(toolCategory("commandExecution")).toBe("Shell");
    expect(toolCategory("mcp__t3__delegate_task")).toBe("MCP");
    expect(toolCategory("Somethingnew")).toBe("Other");
  });
  test("origin", () => {
    expect(codexOrigin("vscode", "T3 Code")).toBe("t3");
    expect(codexOrigin("cli", "codex_cli")).toBe("terminal");
  });
});

describe("sanitize", () => {
  test("masks credentials before shortening", () => {
    const secret = `ghp_${"a".repeat(36)}`;
    expect(sanitize(`auth failed for ${secret}`)).toBe("auth failed for [masked]");
    expect(sanitize(`${"x".repeat(295)} ${secret}`, 300)).not.toContain("ghp_");
    expect(sanitize("password=hunter2 other")).toBe("password=[masked] other");
    expect(sanitize("https://bob:pw123@example.com/x")).toBe("https://bob:[masked]@example.com/x");
    expect(sanitize('{"api_key": "abc123"}')).toBe('{"api_key": "[masked]"}');
  });
  test("limits length and passes ordinary text", () => {
    expect(sanitize("z".repeat(400))).toHaveLength(300);
    expect(sanitize("file not found")).toBe("file not found");
  });
});

describe("commands", () => {
  test("keeps only the program name", () => {
    expect(commandHead("cd /x && FOO=1 /usr/bin/rg secret-pattern src")).toBe("rg");
    expect(commandHead("/bin/bash -lc 'rg foo'")).toBe("rg");
    expect(commandHead("")).toBeNull();
  });
  test("one command line can hold several git actions", () => {
    expect(gitActions("git add . && git -C /x commit -m a && gh pr create")).toBe(",commit,pr_create,");
    expect(gitActions("git status")).toBeNull();
  });
});

describe("Codex", () => {
  const tokenLine = (total: any, last: any = total) => JSON.stringify({ type: "event_msg", timestamp: T, payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last } } });
  test("running totals become differences, with cached tokens removed from input", () => {
    const p = new RolloutParser("th", null);
    p.feed(JSON.stringify({ type: "turn_context", timestamp: T, payload: { model: "gpt-x" } }));
    p.feed(tokenLine({ input_tokens: 100, cached_input_tokens: 60, output_tokens: 10, reasoning_output_tokens: 4 }));
    p.feed(tokenLine({ input_tokens: 100, cached_input_tokens: 60, output_tokens: 10, reasoning_output_tokens: 4 }));
    p.feed(tokenLine({ input_tokens: 300, cached_input_tokens: 200, output_tokens: 15, reasoning_output_tokens: 4 }));
    const { usage } = p.finish();
    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({ model: "gpt-x", uncachedInput: 40, cacheRead: 60, output: 10, thinking: 4 });
    expect(usage[1]).toMatchObject({ uncachedInput: 60, cacheRead: 140, output: 5, thinking: 0 });
  });
  test("usage carries the Effort of its turn", () => {
    const p = new RolloutParser("th", null);
    p.feed(JSON.stringify({ type: "turn_context", timestamp: T, payload: { model: "gpt-x", effort: "high" } }));
    p.feed(tokenLine({ input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }));
    p.feed(JSON.stringify({ type: "turn_context", timestamp: T, payload: { model: "gpt-x" } }));
    p.feed(tokenLine({ input_tokens: 20, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 }));
    expect(p.finish().usage.map((u) => u.effort)).toEqual(["high", null]);
  });

  test("only the first metadata line describes the thread", () => {
    const p = new RolloutParser("th", null);
    p.feed(JSON.stringify({ type: "session_meta", payload: { id: "th", parent_thread_id: "p1", originator: "T3 Code" } }));
    p.feed(JSON.stringify({ type: "session_meta", payload: { id: "p1", parent_thread_id: null, originator: "other" } }));
    expect(p.finish()).toMatchObject({ parentThreadId: "p1", originator: "T3 Code" });
  });
  test("items map onto Tool Calls and diffs count lines", () => {
    const item = (id: string, type: string, json: any) => ({ item_id: id, item_type: type, created_at_ms: 1000, started_at_ms: 1000, completed_at_ms: 1500, item_json: JSON.stringify({ type, ...json }) });
    const s = summarizeCodexItems("th", [
      item("1", "commandExecution", { command: "bash -lc 'pytest -q'", status: "failed", exitCode: 3, durationMs: 42, aggregatedOutput: "E failed" }),
      item("2", "mcpToolCall", { server: "srv", tool: "go", status: "failed", durationMs: 1, error: { message: "bad" } }),
      item("3", "fileChange", { status: "completed", changes: [{ diff: "+++ a\n--- b\n+x\n+y\n-z" }] }),
      item("4", "userMessage", {}),
    ]);
    expect(s.turns).toBe(1);
    expect(s.tools[0]).toMatchObject({ category: "Shell", detail: "pytest", exitCode: 3, failureKind: "non_zero_exit", durationMs: 42, errorText: "E failed" });
    expect(s.tools[1]).toMatchObject({ name: "mcp__srv__go", category: "MCP", mcpServer: "srv", failureKind: "mcp" });
    expect(s.linesAdded).toBe(2);
    expect(s.linesRemoved).toBe(1);
  });
  test("subagents resolve to the top of their tree, surviving cycles and missing parents", () => {
    const parents = new Map<string, string | null>([["a", null], ["b", "a"], ["c", "b"], ["x", "y"], ["y", "x"], ["o", "gone"]]);
    expect(rootThread("c", parents)).toBe("a");
    expect(rootThread("o", parents)).toBe("o");
    expect(["x", "y"]).toContain(rootThread("x", parents));
  });
});

describe("Project resolution", () => {
  const home = "/h";
  const git: GitProbe = {
    repositoryRoot: (cwd) => (cwd.startsWith("/h/Work/Repo") ? "/h/Work/Repo" : cwd === "/h/.t3/projects/repo" ? "/h/.t3/projects/repo" : null),
    remoteName: (root) => (root.toLowerCase().endsWith("/repo") ? "Repo" : null),
  };
  const layouts = [
    { path: "{root}/.claude/worktrees", worktree: true },
    { path: "~/.t3/worktrees/{project}", worktree: true },
    { path: "~/.t3/projects/{project}", worktree: false },
    { path: "~/orca/workspaces/{project}", worktree: true },
  ];
  const resolver = () => new ProjectResolver(home, git, ["/h/Work/Repo"], layouts);
  test("all checkouts of one repository are one Project", () => {
    const r = resolver();
    expect(r.resolve("/h/Work/Repo/sub").project).toBe("Repo");
    expect(r.resolve("/h/.t3/projects/repo").project).toBe("Repo");
  });
  test("deleted worktrees still resolve, keeping the worktree path", () => {
    const r = resolver();
    expect(r.resolve("/h/.t3/worktrees/repo/feature-1")).toEqual({ project: "Repo", worktree: "/h/.t3/worktrees/repo/feature-1" });
    expect(r.resolve("/h/Work/Repo/.claude/worktrees/agent-1")).toEqual({ project: "Repo", worktree: "/h/Work/Repo/.claude/worktrees/agent-1" });
  });
  test("any configured layout counts, such as Orca workspaces", () => {
    expect(resolver().resolve("/h/orca/workspaces/repo/feature-2")).toEqual({ project: "Repo", worktree: "/h/orca/workspaces/repo/feature-2" });
  });
  test("a deleted managed checkout joins its repository by name", () => {
    const r = resolver();
    expect(r.resolve("/h/.t3/projects/REPO")).toEqual({ project: "Repo", worktree: null });
  });
  test("a directory outside any repository is its own Project", () => {
    expect(resolver().resolve("/h/.t3/scratch/a").project).toBe("~/.t3/scratch/a");
  });
  test("configured folders gather the directories below them into one Project", () => {
    const r = new ProjectResolver(home, git, ["/h/Work/Repo"], layouts, [
      { project: "(scratch)", path: "~/.t3/scratch", includeRepositories: false },
      { project: "(scratchpads)", path: "/tmp/claude-*", includeRepositories: false },
    ]);
    expect(r.resolve("/h/.t3/scratch/a").project).toBe("(scratch)");
    expect(r.resolve("/h/.t3/scratch/b/deeper").project).toBe("(scratch)");
    expect(r.resolve("/tmp/claude-1000/x/scratchpad").project).toBe("(scratchpads)");
    expect(r.resolve("/h/.t3/scratchy").project).toBe("~/.t3/scratchy");
    expect(r.resolve("/h/Work/Repo/sub").project).toBe("Repo");
  });
  test("a folder that includes repositories wins over the ones inside it", () => {
    const folder = { project: "evals", path: "/h/Work/Repo/runs" };
    const plain = new ProjectResolver(home, git, [], layouts, [{ ...folder, includeRepositories: false }]);
    const including = new ProjectResolver(home, git, [], layouts, [{ ...folder, includeRepositories: true }]);
    expect(plain.resolve("/h/Work/Repo/runs/r1").project).toBe("Repo");
    expect(including.resolve("/h/Work/Repo/runs/r1")).toEqual({ project: "evals", worktree: null });
    expect(including.resolve("/h/Work/Repo/sub").project).toBe("Repo");
  });
});

describe("Settings", () => {
  test("local settings merge over the defaults key by key, and null switches one off", () => {
    const base = { sources: { t3: { state: "a" }, orca: { sessions: "b" } }, checkoutLayouts: { x: { path: "p", worktree: true } }, projectAliases: {} };
    const local = { sources: { t3: { state: "c" } }, checkoutLayouts: { x: null }, projectAliases: { A: ["B"] } };
    expect(mergeSettings(base, local)).toEqual({ sources: { t3: { state: "c" }, orca: { sessions: "b" } }, checkoutLayouts: { x: null }, projectAliases: { A: ["B"] } });
  });
});

test("project folders are paths or objects, and null switches one off", () => {
  expect(readProjectFolders({ a: ["~/x", { path: "~/y", includeRepositories: true }], b: null })).toEqual([
    { project: "a", path: "~/x", includeRepositories: false },
    { project: "a", path: "~/y", includeRepositories: true },
  ]);
});

describe("Project names", () => {
  const names = new ProjectNames({ NewName: ["OldName"] }, [
    { name: "newname", n: 3 },
    { name: "Repo", n: 5 },
    { name: "repo", n: 2 },
  ]);
  test("a listed earlier name joins its Project, ignoring case", () => {
    expect(names.project("OldName")).toBe("NewName");
    expect(names.project("oldname")).toBe("NewName");
    expect(names.project("newname")).toBe("NewName");
  });
  test("names that differ only in case take the most used spelling", () => {
    expect(names.project("repo")).toBe("Repo");
    expect(names.project("REPO")).toBe("Repo");
    expect(names.project("other")).toBe("other");
  });
  test("pull request repositories merge by their name part", () => {
    expect(names.repository("octocat/oldname")).toBe("octocat/NewName");
    expect(names.repository("Octocat/NewName")).toBe("octocat/NewName");
  });
});

test("cost uses each token type's rate and is 0 for unknown models", () => {
  expect(estimateCost("no-such-model", { uncachedInput: 1, cacheRead: 1, cacheWrite: 1, output: 1 })).toBe(0);
});

// Minimal protobuf writer, enough to build Antigravity rows.
type Field = [number, number | string | Uint8Array];
function pb(...fields: Field[]): Uint8Array {
  const out: number[] = [];
  const varint = (n: number) => {
    let v = BigInt(n);
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) byte |= 0x80;
      out.push(byte);
    } while (v > 0n);
  };
  for (const [field, value] of fields) {
    if (typeof value === "number") {
      varint(field << 3);
      varint(value);
    } else {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      varint((field << 3) | 2);
      varint(bytes.length);
      out.push(...bytes);
    }
  }
  return new Uint8Array(out);
}
const at = (seconds: number) => pb([1, 1_800_000_000 + seconds], [2, 500_000_000]);
const usageMsg = (responseId: string) => pb([1, 1532], [2, 1000], [3, 300], [5, 9000], [9, 120], [10, 180], [7, responseId]);
function step(idx: number, stepType: number, status: number, metadata: Uint8Array, payload: Uint8Array | null = null, error: Uint8Array | null = null) {
  return { idx, step_type: stepType, status, metadata, step_payload: payload, error_details: error };
}

describe("Antigravity conversations", () => {
  test("agy model names split into model and Effort", () => {
    expect(agyModel("gemini-4-neon", "Gemini 4 Neon (High)")).toEqual({ model: "gemini-4-neon", effort: "high" });
    expect(agyModel(null, "Gemini 4 Neon (Medium)")).toEqual({ model: "gemini-4-neon", effort: "medium" });
  });

  test("usage, turns, tool outcomes and provider errors are read from protobuf rows", () => {
    const steps = [
      step(0, 14, 3, pb([1, at(0)]), pb([19, pb([2, "Fix the build"])])),
      step(1, 15, 3, pb([1, at(2)], [8, at(4)], [9, usageMsg("r1")])),
      step(2, 132, 3, pb([1, at(5)], [4, pb([1, "call_1"], [2, "run_command"], [3, JSON.stringify({ CommandLine: "git push origin main" })])], [6, at(5)], [8, at(7)]),
        pb([140, pb([2, pb([1, "Command exited with code 1.\n"])])])),
      step(3, 132, 7, pb([1, at(8)], [4, pb([1, "call_2"], [2, "call_mcp_tool"], [3, JSON.stringify({ ServerName: "ha", ToolName: "get_state" })])]), null, pb([2, "not found"])),
      step(4, 132, 6, pb([1, at(9)], [4, pb([1, "call_3"], [2, "read_file"], [3, "{}"])])),
      step(5, 17, 3, pb([1, at(10)]), pb([24, pb([3, pb([1, "Quota reached"], [2, "RESOURCE_EXHAUSTED (code 429): Quota reached"], [7, 429])])])),
      step(6, 14, 3, pb([1, at(20)]), pb([19, pb([2, "/usage"])])),
    ];
    const gens = [{ idx: 0, data: pb([1, pb([4, usageMsg("r1")], [19, "gemini-4-neon"], [21, "Gemini 4 Neon (High)"])]) }];
    const r = parseAgyConversation("c1", steps, gens);
    expect(r.usage).toEqual([{ key: "agy:c1:0", ts: 1_800_000_004_500, model: "gemini-4-neon", uncachedInput: 1000, cacheRead: 9000, cacheWrite: 0, output: 300, thinking: 120, effort: "high" }]);
    expect(r.facts).toMatchObject({ title: "Fix the build", turns: 1, slashCommands: 1, assistantMessages: 1, hasReply: true, peakContext: 10000, startedAt: 1_800_000_000_500 });
    expect(r.tools.map((t) => [t.name, t.category, t.outcome, t.failureKind, t.exitCode])).toEqual([
      ["run_command", "Shell", "tool_failure", "non_zero_exit", 1],
      ["mcp__ha__get_state", "MCP", "tool_failure", "mcp", null],
      ["read_file", "File Read", "interruption", "cancelled", null],
    ]);
    expect(r.tools[0]).toMatchObject({ detail: "git", gitActions: ",push,", durationMs: 2000 });
    expect(r.events).toEqual([{ ts: 1_800_000_010_500, kind: "provider_error", subkind: "RESOURCE_EXHAUSTED", detail: "Quota reached" }]);
  });

  test("an unreadable row is counted, not guessed at", () => {
    const r = parseAgyConversation("c2", [step(0, 15, 3, new Uint8Array([0xff]))], [{ idx: 0, data: new Uint8Array([0x0a, 0x05]) }]);
    expect(r.badLines).toBe(2);
    expect(r.usage).toHaveLength(0);
  });
});

describe("Orca records", () => {
  test("a chat maps every handle in its chain to a dashboard Session id", () => {
    const r = parseOrcaRecord(JSON.stringify({
      sessionId: "o1", provider: "claude", conversationName: "Fix it", createdAt: 5,
      providerHandleChain: [{ handle: { provider: "claude", sessionId: "a" } }, { handle: { provider: "claude", sessionId: "b" } }, { handle: { provider: "claude", sessionId: "b" } }],
      forkedFrom: { sessionId: "o0" }, conversationCommand: { command: "clear", replacementSessionId: "o2" },
    }))!;
    expect(r).toMatchObject({ title: "Fix it", native: ["claude:a", "claude:b"], forkedFrom: "o0", replacedBy: "o2", createdAt: 5 });
  });

  test("Antigravity chats use the ACP native id and the agy Source", () => {
    const r = parseOrcaRecord(JSON.stringify({ sessionId: "o3", provider: "antigravity", providerHandleChain: [{ handle: { transport: "acp", agent: "antigravity", nativeId: "x" } }] }))!;
    expect(r.native).toEqual(["agy:x"]);
  });

  test("broken records and Orca's zone-less UTC times are handled", () => {
    expect(parseOrcaRecord("{")).toBeNull();
    expect(orcaTime("2026-11-30 20:05:00")).toBe(Date.parse("2026-11-30T20:05:00Z"));
    expect(orcaTime(null)).toBeNull();
  });
});

describe("Gemini prices", () => {
  test("Gemini 4 Neon is priced at the AI Studio list rates", () => {
    expect(estimateCost("gemini-4-neon", { uncachedInput: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 1_000_000 })).toBeCloseTo(3 + 0.15 + 15, 6);
  });
});

test("Fable 5.2 is priced at its standard list rates", () => {
  expect(estimateCost("claude-fable-5-2", { uncachedInput: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 })).toBeCloseTo(8 + 0.2 + 10 + 40, 6);
});
