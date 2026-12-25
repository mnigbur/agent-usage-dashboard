import type { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { checkoutLayouts, paths, projectFolders, settings } from "../config.ts";
import { openDatabase, openReadOnly } from "../db.ts";
import { codexOrigin, sanitize } from "../domain/classify.ts";
import { estimateCost, ratesOf } from "../domain/pricing.ts";
import { ProjectNames } from "../domain/project-names.ts";
import { parseAgyConversation, type AgyGenRow, type AgyStepRow } from "./agy.ts";
import { ClaudeTranscriptParser } from "./claude.ts";
import { rootThread, RolloutParser, summarizeCodexItems, type CodexItem } from "./codex.ts";
import { orcaThreadId, orcaTime, parseOrcaRecord, type OrcaRecord } from "./orca.ts";
import { ProjectResolver, realGit } from "./projects.ts";
import type { EventRow, ParsedConversation, ToolRow, UsageRow } from "./types.ts";

async function* readLines(path: string): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.file(path).stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = buffer.indexOf("\n", start); end >= 0; end = buffer.indexOf("\n", start)) {
      yield buffer.slice(start, end);
      start = end + 1;
    }
    buffer = buffer.slice(start);
  }
  if (buffer) yield buffer;
}

class Importer {
  private readonly dirty = new Set<string>();
  private readonly issues = new Map<string, number>();
  private journals: string[] = [];
  filesSeen = 0;
  filesChanged = 0;
  private readonly signature;
  private readonly insertUsage;
  private readonly insertTool;
  private readonly insertEvent;
  private readonly insertStop;
  private readonly insertModel;

  constructor(private readonly db: Database) {
    this.signature = db.query<{ signature: string }, [string]>("SELECT signature FROM imported_files WHERE path = ?");
    this.insertUsage = db.query(`INSERT OR IGNORE INTO usage (key,file,session_id,subagent_id,ts,model,uncached_input,cache_read,cache_write,output,thinking,est_cost,cost,effort)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.insertTool = db.query(`INSERT OR IGNORE INTO tool_calls (id,file,session_id,subagent_id,ts,name,category,detail,mcp_server,duration_ms,outcome,failure_kind,exit_code,error_text,git_actions)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.insertEvent = db.query("INSERT INTO events (file,session_id,subagent_id,ts,kind,subkind,detail,tokens_before,tokens_after,duration_ms) VALUES (?,?,?,?,?,?,?,?,?,?)");
    this.insertStop = db.query("INSERT INTO stop_reasons (file,session_id,ts,reason,n) VALUES (?,?,?,?,?)");
    this.insertModel = db.query("INSERT OR IGNORE INTO session_models (session_id,model) VALUES (?,?)");
  }

  private noteIssue(source: string, issue: string, n = 1): void {
    if (n > 0) this.issues.set(`${source}\u0000${issue}`, (this.issues.get(`${source}\u0000${issue}`) ?? 0) + n);
  }

  private isUnchanged(path: string, signature: string): boolean {
    this.filesSeen += 1;
    return this.signature.get(path)?.signature === signature;
  }

  private clearFile(path: string): void {
    for (const table of ["usage", "tool_calls", "events", "stop_reasons"]) this.db.query(`DELETE FROM ${table} WHERE file = ?`).run(path);
  }

  private markImported(path: string, source: string, signature: string): void {
    this.filesChanged += 1;
    this.db.query("INSERT OR REPLACE INTO imported_files (path,source,signature,imported_at) VALUES (?,?,?,?)").run(path, source, signature, Date.now());
  }

  private writeFacts(file: string, sessionId: string, subagentId: string | null, usage: UsageRow[], tools: ToolRow[], events: EventRow[]): void {
    for (const u of usage) {
      const est = estimateCost(u.model, u);
      this.insertUsage.run(u.key, file, sessionId, subagentId, u.ts, u.model, u.uncachedInput, u.cacheRead, u.cacheWrite, u.output, u.thinking, est, est, u.effort);
      this.insertModel.run(sessionId, u.model);
    }
    for (const t of tools) {
      this.insertTool.run(t.id, file, sessionId, subagentId, t.ts, t.name, t.category, t.detail, t.mcpServer, t.durationMs, t.outcome, t.failureKind, t.exitCode, t.errorText, t.gitActions);
    }
    for (const e of events) {
      this.insertEvent.run(file, sessionId, subagentId, e.ts, e.kind, e.subkind, e.detail ?? null, e.tokensBefore ?? null, e.tokensAfter ?? null, e.durationMs ?? null);
    }
    this.dirty.add(sessionId);
  }

  async importClaude(): Promise<void> {
    if (!existsSync(paths.claudeProjects)) return;
    const glob = new Bun.Glob("*/**/*.jsonl");
    const files: string[] = [];
    for await (const rel of glob.scan({ cwd: paths.claudeProjects, onlyFiles: true })) files.push(rel);
    // Main transcripts first, so Subagent Runs always find their Session.
    files.sort((a, b) => a.split("/").length - b.split("/").length);
    const journals: string[] = [];
    for (const rel of files) {
      const name = basename(rel);
      if (name === "journal.jsonl") {
        journals.push(join(paths.claudeProjects, rel));
        continue;
      }
      const path = join(paths.claudeProjects, rel);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      const signature = `${stat.size}:${stat.mtimeMs}`;
      if (this.isUnchanged(path, signature)) continue;
      const parser = new ClaudeTranscriptParser();
      for await (const line of readLines(path)) parser.feed(line);
      const parsed = parser.finish();
      this.noteIssue("claude", "unparseable lines", parsed.badLines);
      const segments = rel.split("/");
      const isSubagent = segments.includes("subagents");
      const nativeSession = (isSubagent ? segments[1] : name.replace(/\.jsonl$/, ""))!;
      const sessionId = `claude:${nativeSession}`;
      const subagentId = isSubagent ? `claude:${name.replace(/\.jsonl$/, "")}` : null;
      this.db.transaction(() => {
        this.clearFile(path);
        if (isSubagent) this.upsertClaudeSubagent(path, segments, sessionId, subagentId!, parsed.facts);
        else this.upsertClaudeSession(path, nativeSession, sessionId, parsed.facts);
        this.writeFacts(path, sessionId, subagentId, parsed.usage, parsed.tools, parsed.events);
        for (const [reason, { n, ts }] of parsed.stopReasons) this.insertStop.run(path, sessionId, ts, reason, n);
        for (const pr of parsed.prs) {
          this.db.query(`INSERT INTO prs (url,session_id,repository,number,linked_at) VALUES (?,?,?,?,?)
            ON CONFLICT(url) DO UPDATE SET session_id = COALESCE(prs.session_id, excluded.session_id)`).run(pr.url, sessionId, pr.repository, pr.number, pr.ts);
        }
        this.markImported(path, "claude", signature);
      })();
    }
    this.journals = journals;
  }

  private upsertClaudeSession(path: string, nativeId: string, id: string, f: ClaudeParsedFacts): void {
    this.db.query(`INSERT INTO sessions (id,source,native_id,transcript_path,title,cwd,git_branch,origin,version,started_at,ended_at,active_ms,turns,slash_commands,assistant_messages,has_reply,
        thinking_blocks,thinking_ms,peak_context,recorded_cost,api_ms,tool_ms,lines_added,lines_removed)
      VALUES (?,'claude',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET transcript_path=excluded.transcript_path,title=excluded.title,cwd=COALESCE(excluded.cwd,sessions.cwd),git_branch=excluded.git_branch,origin=excluded.origin,version=excluded.version,
        started_at=excluded.started_at,ended_at=excluded.ended_at,active_ms=excluded.active_ms,turns=excluded.turns,slash_commands=excluded.slash_commands,assistant_messages=excluded.assistant_messages,has_reply=excluded.has_reply,
        thinking_blocks=excluded.thinking_blocks,thinking_ms=excluded.thinking_ms,peak_context=excluded.peak_context,recorded_cost=excluded.recorded_cost,api_ms=excluded.api_ms,tool_ms=excluded.tool_ms,
        lines_added=excluded.lines_added,lines_removed=excluded.lines_removed`).run(
      id, nativeId, path, f.title, f.cwd, f.gitBranch, f.origin, f.version, f.startedAt, f.endedAt, f.activeMs, f.turns, f.slashCommands, f.assistantMessages, f.hasReply ? 1 : 0,
      f.thinkingBlocks, f.thinkingMs, f.peakContext, f.recordedCost, f.apiMs, f.toolMs, f.linesAdded, f.linesRemoved);
  }

  private upsertClaudeSubagent(path: string, segments: string[], sessionId: string, subagentId: string, f: ClaudeParsedFacts): void {
    const metaPath = path.replace(/\.jsonl$/, ".meta.json");
    let meta: any = {};
    try {
      meta = JSON.parse(readFileSync(metaPath, "utf8"));
    } catch {
      this.noteIssue("claude", "subagent without metadata");
    }
    const kind = segments.includes("workflows") ? "workflow" : "subagent";
    const outcome = kind === "subagent" && meta.finished === true ? "completed" : "unknown";
    this.db.query(`INSERT INTO subagent_runs (id,session_id,parent_id,source,kind,agent_type,spawn_depth,outcome,started_at,ended_at)
      VALUES (?,?,?,'claude',?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at,ended_at=excluded.ended_at,agent_type=excluded.agent_type,
        outcome=CASE WHEN subagent_runs.outcome='unknown' THEN excluded.outcome ELSE subagent_runs.outcome END`).run(
      subagentId, sessionId, meta.parentAgentId ? `claude:agent-${meta.parentAgentId}` : null, kind, meta.agentType ?? null, meta.spawnDepth ?? null, outcome, f.startedAt, f.endedAt);
  }

  private async applyWorkflowOutcomesFor(path: string): Promise<void> {
    for await (const line of readLines(path)) {
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if ((row.type === "result" || row.type === "failed") && row.agentId) {
        this.db.query("UPDATE subagent_runs SET outcome = ? WHERE id = ?").run(row.type === "result" ? "completed" : "failed", `claude:agent-${String(row.agentId).replace(/^agent-/, "")}`);
      }
    }
  }

  /** Workflow outcomes live in a journal beside the runs, so they are applied once every run is imported. */
  async applyJournals(): Promise<void> {
    for (const journal of this.journals) await this.applyWorkflowOutcomesFor(journal);
  }

  async importCodex(): Promise<void> {
    if (!existsSync(paths.codexState) || !existsSync(paths.codexHistory)) return;
    const state = openReadOnly(paths.codexState);
    const history = openReadOnly(paths.codexHistory);
    try {
      const threads = state.query<any, []>("SELECT id,rollout_path,source,cwd,git_branch,cli_version,model,name,title,updated_at_ms,thread_source FROM threads").all();
      const itemStamps = new Map(history.query<any, []>("SELECT thread_id, COUNT(*) AS n, MAX(updated_at_ordinal) AS u, MAX(completed_at_ms) AS c FROM thread_items GROUP BY thread_id").all().map((r) => [r.thread_id, `${r.n}:${r.u}:${r.c}`]));
      const parents = new Map<string, string | null>();
      for (const t of threads) parents.set(t.id, this.spawnParent(t));
      // Guardian-style threads only state their parent inside the rollout, so read that before resolving roots.
      for (const t of threads) {
        if (parents.get(t.id) === null && String(t.source).startsWith("{") && existsSync(t.rollout_path)) {
          for await (const line of readLines(t.rollout_path)) {
            try {
              parents.set(t.id, JSON.parse(line).payload?.parent_thread_id ?? null);
            } catch {}
            break;
          }
        }
      }
      for (const t of threads) {
        if (!existsSync(t.rollout_path)) continue;
        const stat = statSync(t.rollout_path);
        const signature = `${stat.size}:${stat.mtimeMs}:${t.updated_at_ms}:${itemStamps.get(t.id) ?? "none"}`;
        if (this.isUnchanged(t.rollout_path, signature)) continue;
        await this.importCodexThread(t, history, parents, signature);
        if (!itemStamps.has(t.id)) this.noteIssue("codex", "thread has no stored items");
      }
    } finally {
      state.close();
      history.close();
    }
  }

  private spawnParent(thread: any): string | null {
    if (!String(thread.source).startsWith("{")) return null;
    try {
      return JSON.parse(thread.source)?.subagent?.thread_spawn?.parent_thread_id ?? null;
    } catch {
      return null;
    }
  }

  private async importCodexThread(t: any, history: Database, parents: Map<string, string | null>, signature: string): Promise<void> {
    const parser = new RolloutParser(t.id, t.model);
    for await (const line of readLines(t.rollout_path)) parser.feed(line);
    const rollout = parser.finish();
    this.noteIssue("codex", "unparseable lines", rollout.badLines);
    const items = history.query<CodexItem, [string]>("SELECT item_id,item_type,created_at_ms,started_at_ms,completed_at_ms,item_json FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal").all(t.id);
    const summary = summarizeCodexItems(t.id, items);
    const turns = history.query<any, [string]>("SELECT turn_id,status,error_json,started_at,completed_at,duration_ms FROM thread_turns WHERE thread_id = ?").all(t.id);
    const events: EventRow[] = [...summary.compactions];
    let activeMs = 0;
    for (const turn of turns) {
      activeMs += turn.duration_ms ?? 0;
      const ts = (turn.completed_at ?? turn.started_at ?? 0) * 1000 || rollout.endedAt || 0;
      if (turn.status === "interrupted") events.push({ ts, kind: "interruption", subkind: "user" });
      else if (turn.status === "failed") {
        const error = turn.error_json ? JSON.parse(turn.error_json) : {};
        const info = typeof error.codexErrorInfo === "string" ? error.codexErrorInfo : error.codexErrorInfo ? Object.keys(error.codexErrorInfo)[0]! : "unknown";
        events.push({ ts, kind: "turn_failure", subkind: info, detail: sanitize(error.message) });
        if (["usageLimitExceeded", "serverOverloaded", "httpConnectionFailed", "internalServerError"].includes(info)) {
          events.push({ ts, kind: "provider_error", subkind: info, detail: sanitize(error.message) });
        }
      }
    }
    const root = rootThread(t.id, parents);
    const isSubagent = root !== t.id;
    const sessionId = `codex:${root}`;
    const subagentId = isSubagent ? `codex:${t.id}` : null;
    this.db.transaction(() => {
      this.clearFile(t.rollout_path);
      if (isSubagent) {
        this.db.query(`INSERT INTO subagent_runs (id,session_id,parent_id,source,kind,agent_type,outcome,started_at,ended_at,lines_added,lines_removed)
          VALUES (?,?,?,'codex','subagent',?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id,started_at=excluded.started_at,ended_at=excluded.ended_at,outcome=excluded.outcome,lines_added=excluded.lines_added,lines_removed=excluded.lines_removed`).run(
          subagentId!, sessionId, `codex:${parents.get(t.id)}`, t.thread_source ?? "subagent",
          turns.some((turn) => turn.status === "failed") ? "failed" : turns.every((turn) => turn.status === "completed") && turns.length > 0 ? "completed" : "unknown",
          rollout.startedAt, rollout.endedAt, summary.linesAdded, summary.linesRemoved);
      } else {
        const hasReply = summary.assistantMessages > 0 || rollout.usage.length > 0;
        this.db.query(`INSERT INTO sessions (id,source,native_id,transcript_path,title,cwd,git_branch,origin,version,started_at,ended_at,active_ms,turns,assistant_messages,has_reply,thinking_blocks,peak_context,lines_added,lines_removed)
          VALUES (?,'codex',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET transcript_path=excluded.transcript_path,title=excluded.title,cwd=excluded.cwd,git_branch=excluded.git_branch,origin=excluded.origin,version=excluded.version,started_at=excluded.started_at,ended_at=excluded.ended_at,
            active_ms=excluded.active_ms,turns=excluded.turns,assistant_messages=excluded.assistant_messages,has_reply=excluded.has_reply,thinking_blocks=excluded.thinking_blocks,peak_context=excluded.peak_context,lines_added=excluded.lines_added,lines_removed=excluded.lines_removed`).run(
          sessionId, t.id, t.rollout_path, sanitize(t.name || t.title, 120), t.cwd, t.git_branch, codexOrigin(t.source, rollout.originator), t.cli_version || null, rollout.startedAt, rollout.endedAt, activeMs,
          summary.turns, summary.assistantMessages, hasReply ? 1 : 0, summary.thinkingBlocks, rollout.peakContext, summary.linesAdded, summary.linesRemoved);
      }
      this.writeFacts(t.rollout_path, sessionId, subagentId, rollout.usage, summary.tools, events);
      this.markImported(t.rollout_path, "codex", signature);
    })();
  }

  importAgy(): void {
    // Orca keeps the conversations of its own Antigravity chats in a separate folder. An id found in two folders counts once.
    const files = new Map<string, string>();
    for (const folder of paths.agyConversations) {
      if (!existsSync(folder)) continue;
      for (const name of new Bun.Glob("*.db").scanSync({ cwd: folder, onlyFiles: true })) {
        const id = name.replace(/\.db$/, "");
        if (!files.has(id)) files.set(id, join(folder, name));
      }
    }
    if (!files.size) return;
    const summaries = new Map<string, any>();
    const parents = new Map<string, string | null>();
    if (existsSync(paths.agySummaries)) {
      const db = openReadOnly(paths.agySummaries);
      try {
        for (const row of db.query<any, []>("SELECT conversation_id,title,workspace_uris,agent_name,parent_conversation_id,nesting_depth,status,killed FROM conversation_summaries").all()) {
          summaries.set(row.conversation_id, row);
          parents.set(row.conversation_id, row.parent_conversation_id || null);
        }
        for (const row of db.query<any, []>("SELECT conversation_id,parent_id FROM conversation_parents").all()) {
          if (row.parent_id) parents.set(row.conversation_id, row.parent_id);
        }
      } finally {
        db.close();
      }
    }
    // Prompts typed into the interactive CLI are logged here; conversations absent from it were started with -p or by a parent.
    const interactive = new Set<string>();
    if (existsSync(paths.agyHistory)) {
      for (const line of readFileSync(paths.agyHistory, "utf8").split("\n")) {
        try {
          const id = JSON.parse(line).conversationId;
          if (id) interactive.add(id);
        } catch {}
      }
    }
    for (const id of files.keys()) parents.set(id, parents.get(id) ?? null);
    for (const [id, path] of files) {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
      const root = rootThread(id, parents);
      const summary = summaries.get(id);
      const signature = `${stat.size}:${stat.mtimeMs}:${wal?.size ?? 0}:${wal?.mtimeMs ?? 0}:${root}:${interactive.has(id)}`;
      if (this.isUnchanged(path, signature)) continue;
      let parsed: ParsedConversation;
      const conversation = openReadOnly(path);
      try {
        parsed = parseAgyConversation(
          id,
          conversation.query<AgyStepRow, []>("SELECT idx,step_type,status,metadata,error_details,step_payload FROM steps ORDER BY idx").all(),
          conversation.query<AgyGenRow, []>("SELECT idx,data FROM gen_metadata ORDER BY idx").all(),
        );
      } catch {
        this.noteIssue("agy", "unreadable conversation database");
        continue;
      } finally {
        conversation.close();
      }
      this.noteIssue("agy", "unreadable rows", parsed.badLines);
      const f = parsed.facts;
      const isSubagent = root !== id;
      const sessionId = `agy:${root}`;
      const subagentId = isSubagent ? `agy:${id}` : null;
      let cwd: string | null = null;
      try {
        const first = JSON.parse(summary?.workspace_uris ?? "[]")[0];
        if (typeof first === "string" && first.startsWith("file://")) cwd = decodeURIComponent(first.slice("file://".length));
      } catch {}
      // Conversations run over ACP, as in Orca chats, have no summary but keep their folder in a .meta file.
      if (!summary) {
        try {
          const meta = JSON.parse(readFileSync(path.replace(/\.db$/, ".meta"), "utf8"));
          if (typeof meta.cwd === "string") cwd = meta.cwd;
        } catch {}
        if (!cwd) this.noteIssue("agy", "conversation without summary");
      }
      this.db.transaction(() => {
        this.clearFile(path);
        if (isSubagent) {
          const outcome = Number(summary?.killed) ? "failed" : summary?.status === "CASCADE_RUN_STATUS_IDLE" ? "completed" : "unknown";
          this.db.query(`INSERT INTO subagent_runs (id,session_id,parent_id,source,kind,agent_type,spawn_depth,outcome,started_at,ended_at)
            VALUES (?,?,?,'agy','subagent',?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id,parent_id=excluded.parent_id,agent_type=excluded.agent_type,spawn_depth=excluded.spawn_depth,outcome=excluded.outcome,started_at=excluded.started_at,ended_at=excluded.ended_at`).run(
            subagentId!, sessionId, parents.get(id) === root ? null : `agy:${parents.get(id)}`, summary?.agent_name || null, summary?.nesting_depth ?? null, outcome, f.startedAt, f.endedAt);
        } else {
          this.db.query(`INSERT INTO sessions (id,source,native_id,transcript_path,title,cwd,origin,started_at,ended_at,active_ms,turns,slash_commands,assistant_messages,has_reply,thinking_blocks,peak_context)
            VALUES (?,'agy',?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET transcript_path=excluded.transcript_path,title=excluded.title,cwd=COALESCE(excluded.cwd,sessions.cwd),origin=excluded.origin,started_at=excluded.started_at,ended_at=excluded.ended_at,
              active_ms=excluded.active_ms,turns=excluded.turns,slash_commands=excluded.slash_commands,assistant_messages=excluded.assistant_messages,has_reply=excluded.has_reply,thinking_blocks=excluded.thinking_blocks,peak_context=excluded.peak_context`).run(
            sessionId, id, path, sanitize(summary?.title, 120) ?? f.title, cwd, interactive.has(id) ? "terminal" : "automation", f.startedAt, f.endedAt, f.activeMs,
            f.turns, f.slashCommands, f.assistantMessages, f.hasReply ? 1 : 0, f.thinkingBlocks, f.peakContext);
        }
        this.writeFacts(path, sessionId, subagentId, parsed.usage, parsed.tools, parsed.events);
        this.markImported(path, "agy", signature);
      })();
    }
  }

  importT3(): void {
    if (!existsSync(paths.t3State)) return;
    const t3 = openReadOnly(paths.t3State);
    const ms = (value: string | null | undefined): number | null => (value ? Date.parse(value) : null);
    try {
      const refs = t3.query<any, []>(`SELECT provider_thread_id, thread_id, provider, json_extract(payload_json,'$.nativeThreadRef.nativeId') AS native FROM orchestration_v2_projection_provider_threads`).all();
      const sessionOf = new Map<string, string>();
      const linkSession = this.db.query("UPDATE sessions SET t3_thread_id = ?, origin = 't3' WHERE id = ?");
      const exists = this.db.query<{ id: string }, [string]>("SELECT id FROM sessions WHERE id = ?");
      const parentSession = this.db.query<{ session_id: string }, [string]>("SELECT session_id FROM subagent_runs WHERE id = ?");
      const threadSession = new Map<string, string>();
      this.db.transaction(() => {
        for (const ref of refs) {
          const prefix = ref.provider === "codex" ? "codex" : ref.provider === "claudeAgent" ? "claude" : null;
          if (!prefix || !ref.native) continue;
          const id = `${prefix}:${ref.native}`;
          const session = exists.get(id)?.id ?? parentSession.get(id)?.session_id;
          if (!session) continue;
          sessionOf.set(ref.provider_thread_id, session);
          if (ref.thread_id) {
            if (!threadSession.has(ref.thread_id)) threadSession.set(ref.thread_id, session);
            if (session === id) linkSession.run(ref.thread_id, id);
          }
        }
        const upsertThread = this.db.query("INSERT OR REPLACE INTO threads (id,title,parent_id,relationship,provider,created_at) VALUES (?,?,?,?,?,?)");
        const prUpsert = this.db.query(`INSERT INTO prs (url,session_id,t3_thread_id,repository,number,state,merged_at,linked_at,additions,deletions) VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(url) DO UPDATE SET session_id=COALESCE(prs.session_id,excluded.session_id),t3_thread_id=excluded.t3_thread_id,state=excluded.state,merged_at=excluded.merged_at,additions=excluded.additions,deletions=excluded.deletions`);
        for (const row of t3.query<any, []>("SELECT thread_id,title,default_provider,created_at,payload_json FROM orchestration_v2_projection_threads").all()) {
          const payload = JSON.parse(row.payload_json);
          const lineage = payload.lineage ?? {};
          upsertThread.run(row.thread_id, sanitize(row.title, 120), lineage.parentThreadId ?? null, lineage.relationshipToParent ?? null, row.default_provider, ms(row.created_at));
          for (const pr of payload.pullRequests ?? []) {
            const snap = pr.snapshot ?? {};
            prUpsert.run(pr.url, threadSession.get(row.thread_id) ?? null, row.thread_id, pr.repository ?? null, pr.number ?? null, snap.state ?? null, ms(snap.mergedAt), ms(pr.linkedAt), snap.additions ?? null, snap.deletions ?? null);
          }
        }
        const upsertSub = this.db.query("INSERT OR REPLACE INTO t3_subagents (id,thread_id,provider,status,started_at,completed_at) VALUES (?,?,?,?,?,?)");
        for (const s of t3.query<any, []>("SELECT subagent_id,thread_id,provider,status,started_at,completed_at FROM orchestration_v2_projection_subagents").all()) {
          upsertSub.run(s.subagent_id, s.thread_id, s.provider, s.status, ms(s.started_at), ms(s.completed_at));
        }
        // Claude transcripts don't record that a turn failed. Codex does, so its T3 copies would double-count.
        this.db.query("DELETE FROM events WHERE file = 't3'").run();
        for (const run of t3.query<any, []>("SELECT run_id,provider_thread_id,completed_at,requested_at FROM orchestration_v2_projection_runs WHERE status='failed' AND provider='claudeAgent'").all()) {
          const session = sessionOf.get(run.provider_thread_id);
          if (session) this.insertEvent.run("t3", session, null, ms(run.completed_at) ?? ms(run.requested_at) ?? 0, "turn_failure", "run_failed", null, null, null, null);
        }
      })();
    } finally {
      t3.close();
    }
  }

  /** Orca is an orchestrator like T3: it adds chat titles, worker lineage and opened pull requests to native Sessions. */
  importOrca(): void {
    if (!existsSync(paths.orcaSessions)) return;
    const records = new Map<string, OrcaRecord>();
    const prActions: any[] = [];
    const domain = openReadOnly(paths.orcaSessions);
    try {
      for (const row of domain.query<{ record_json: string }, []>("SELECT record_json FROM agent_session_records").all()) {
        const record = parseOrcaRecord(row.record_json);
        if (record) records.set(record.sessionId, record);
        else this.noteIssue("orca", "unreadable session record");
      }
      prActions.push(...domain.query<any, []>("SELECT chat_id,forge_host,owner,repo,number,MIN(observed_at) observed_at FROM pr_chat_actions WHERE kind='opened' GROUP BY 1,2,3,4,5").all());
    } finally {
      domain.close();
    }
    for (const record of records.values()) {
      const next = record.replacedBy ? records.get(record.replacedBy) : undefined;
      if (next) next.clearedFrom = record.sessionId;
    }
    let dispatches: any[] = [];
    if (existsSync(paths.orcaOrchestration)) {
      const orchestration = openReadOnly(paths.orcaOrchestration);
      try {
        dispatches = orchestration.query<any, []>(`SELECT d.id, d.assignee_orca_session_id assignee, d.creator_orca_session_id creator, d.status, d.depth, d.created_at, d.completed_at,
            COALESCE(t.task_title, t.display_name) title FROM dispatch_contexts d LEFT JOIN tasks t ON t.id = d.task_id`).all();
      } finally {
        orchestration.close();
      }
    }
    const workerParent = new Map<string, string>();
    for (const d of dispatches) if (d.assignee && d.creator && d.assignee !== d.creator) workerParent.set(d.assignee, d.creator);

    const exists = this.db.query<{ id: string; origin: string }, [string]>("SELECT id, origin FROM sessions WHERE id = ?");
    const parentSession = this.db.query<{ session_id: string }, [string]>("SELECT session_id FROM subagent_runs WHERE id = ?");
    const link = this.db.query("UPDATE sessions SET orca_thread_id = ?, origin = CASE WHEN origin = 't3' THEN origin ELSE 'orca' END WHERE id = ?");
    const upsertThread = this.db.query("INSERT OR REPLACE INTO threads (id,title,parent_id,relationship,provider,created_at,orchestrator) VALUES (?,?,?,?,?,?,'orca')");
    const upsertWorker = this.db.query("INSERT OR REPLACE INTO orca_workers (id,thread_id,parent_thread_id,title,status,depth,started_at,completed_at) VALUES (?,?,?,?,?,?,?,?)");
    const prUpsert = this.db.query(`INSERT INTO prs (url,session_id,repository,number,linked_at) VALUES (?,?,?,?,?)
      ON CONFLICT(url) DO UPDATE SET session_id=COALESCE(prs.session_id,excluded.session_id),linked_at=COALESCE(prs.linked_at,excluded.linked_at)`);
    const sessionOfChat = new Map<string, string>();
    let unmatched = 0;
    this.db.transaction(() => {
      this.db.exec("UPDATE sessions SET orca_thread_id = NULL WHERE orca_thread_id IS NOT NULL");
      this.db.exec("DELETE FROM threads WHERE orchestrator = 'orca'");
      for (const record of records.values()) {
        const thread = orcaThreadId(record.sessionId);
        const worker = workerParent.get(record.sessionId);
        const [parent, relationship] = worker ? [worker, "worker"] : record.clearedFrom ? [record.clearedFrom, "clear"] : record.forkedFrom ? [record.forkedFrom, "fork"] : [null, null];
        upsertThread.run(thread, sanitize(record.title, 120), parent ? orcaThreadId(parent) : null, relationship, record.provider, record.createdAt);
        let matched = false;
        for (const id of record.native) {
          const session = exists.get(id);
          // A native id can also be a Subagent Run; it then belongs to its parent's Session, which keeps its own link.
          const owner = session?.id ?? parentSession.get(id)?.session_id;
          if (!owner) continue;
          matched = true;
          sessionOfChat.set(record.sessionId, owner);
          if (session) link.run(thread, id);
        }
        if (!matched && record.native.length) unmatched += 1;
      }
      for (const d of dispatches) {
        upsertWorker.run(d.id, d.assignee ? orcaThreadId(d.assignee) : null, d.creator ? orcaThreadId(d.creator) : null, sanitize(d.title, 120), d.status, d.depth, orcaTime(d.created_at), orcaTime(d.completed_at));
      }
      for (const pr of prActions) {
        const url = `https://${pr.forge_host}/${pr.owner}/${pr.repo}/pull/${pr.number}`;
        prUpsert.run(url, sessionOfChat.get(pr.chat_id) ?? null, `${pr.owner}/${pr.repo}`, pr.number, pr.observed_at);
      }
    })();
    // Records whose native transcripts are gone or not imported (yet); a count, so it is visible on Data Health.
    this.db.query("INSERT INTO parse_issues (source,issue,n) VALUES ('orca','chat with no imported Session',?) ON CONFLICT(source,issue) DO UPDATE SET n = excluded.n").run(unmatched);
  }

  resolveProjects(): void {
    const known: string[] = [];
    if (existsSync(paths.t3State)) {
      const t3 = openReadOnly(paths.t3State);
      for (const r of t3.query<any, []>("SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL").all()) {
        if (existsSync(join(r.workspace_root, ".git"))) known.push(r.workspace_root);
      }
      t3.close();
    }
    const resolver = new ProjectResolver(paths.home, realGit, known, checkoutLayouts, projectFolders);
    // Directories that exist are resolved first, so their repository names are known when matching deleted worktrees.
    // A directory that resolved to no Project but its own path is tried again, so a layout or folder added to config later still applies.
    // So is one in a folder that takes in repositories, which may have been stored under its repository's name.
    const unresolved = this.db
      .query<{ cwd: string; project: string | null }, []>("SELECT DISTINCT s.cwd, m.project FROM sessions s LEFT JOIN project_map m ON m.cwd = s.cwd WHERE s.cwd IS NOT NULL")
      .all()
      .filter(({ cwd, project }) => {
        if (project === null || /^[/~]/.test(project)) return true;
        const folder = resolver.folderOverRepositories(cwd);
        return folder !== null && folder !== project;
      })
      .map((r) => r.cwd);
    unresolved.sort((a, b) => Number(existsSync(b)) - Number(existsSync(a)));
    const insert = this.db.query("INSERT OR REPLACE INTO project_map (cwd,project,worktree) VALUES (?,?,?)");
    this.db.transaction(() => {
      for (const cwd of unresolved) {
        const { project, worktree } = resolver.resolve(cwd);
        insert.run(cwd, project, worktree);
      }
    })();
    this.db.exec(`UPDATE sessions SET project = (SELECT project FROM project_map m WHERE m.cwd = sessions.cwd), worktree = (SELECT worktree FROM project_map m WHERE m.cwd = sessions.cwd) WHERE cwd IS NOT NULL`);
    this.db.exec("UPDATE sessions SET project = '(unknown)' WHERE project IS NULL");
    this.mergeProjectNames();
  }

  /** Counts renamed Projects and names that differ only in case as one, in Sessions and in pull request repositories. */
  private mergeProjectNames(): void {
    const projects = this.db.query<{ name: string; n: number }, []>("SELECT project name, COUNT(*) n FROM sessions GROUP BY 1").all();
    const repos = this.db.query<{ name: string; n: number }, []>("SELECT repository name, COUNT(*) n FROM prs WHERE repository IS NOT NULL GROUP BY 1").all();
    const names = new ProjectNames(settings.projectAliases, [...projects, ...repos.map((r) => ({ name: r.name.slice(r.name.lastIndexOf("/") + 1), n: r.n }))]);
    const renameProject = this.db.query("UPDATE sessions SET project = ? WHERE project = ?");
    const renameRepo = this.db.query("UPDATE prs SET repository = ? WHERE repository = ?");
    this.db.transaction(() => {
      for (const { name } of projects) if (names.project(name) !== name) renameProject.run(names.project(name), name);
      for (const { name } of repos) if (names.repository(name) !== name) renameRepo.run(names.repository(name), name);
    })();
  }

  /**
   * Fills in requests whose model had no price when they were imported. Already priced requests keep their cost,
   * so a later price change never rewrites history.
   */
  repriceUnpriced(): void {
    const models = this.db.query<{ model: string }, []>("SELECT DISTINCT model FROM usage WHERE est_cost = 0").all();
    this.db.transaction(() => {
      for (const { model } of models) {
        const rates = ratesOf(model);
        if (!rates) continue;
        const [input = 0, output = 0, cacheRead = 0, cacheWrite = 0] = rates;
        for (const row of this.db.query<{ session_id: string }, [string]>("SELECT DISTINCT session_id FROM usage WHERE model = ? AND est_cost = 0").all(model)) this.dirty.add(row.session_id);
        this.db.query("UPDATE usage SET est_cost = uncached_input * ? + output * ? + cache_read * ? + cache_write * ? WHERE model = ? AND est_cost = 0").run(input, output, cacheRead, cacheWrite, model);
      }
    })();
  }

  /** Rolls facts up to each Session changed in this import. */
  finalizeSessions(): void {
    const totals = this.db.query<{ est: number; model: string | null }, [string]>("SELECT COALESCE(SUM(est_cost),0) AS est, (SELECT model FROM usage v WHERE v.session_id = u.session_id GROUP BY model ORDER BY SUM(est_cost + output * 1e-12) DESC LIMIT 1) AS model FROM usage u WHERE session_id = ?");
    const session = this.db.query<any, [string]>("SELECT id, source, recorded_cost FROM sessions WHERE id = ?");
    this.db.transaction(() => {
      for (const id of this.dirty) {
        const s = session.get(id);
        if (!s) {
          this.noteIssue(id.split(":")[0]!, "Subagent Run with no Session");
          continue;
        }
        const { est, model } = totals.get(id)!;
        const recorded = s.recorded_cost as number | null;
        if (recorded !== null && recorded > 0 && est > 0) {
          // Claude records one total per Session. Spreading it across messages keeps per-day and per-model figures summing to it.
          this.db.query("UPDATE usage SET cost = est_cost * ? WHERE session_id = ?").run(recorded / est, id);
          this.db.query("UPDATE sessions SET cost = ?, cost_is_estimated = 0, primary_model = ? WHERE id = ?").run(recorded, model, id);
        } else {
          this.db.query("UPDATE usage SET cost = est_cost WHERE session_id = ?").run(id);
          this.db.query("UPDATE sessions SET cost = ?, cost_is_estimated = 1, primary_model = ? WHERE id = ?").run(est, model, id);
        }
        if (s.source === "codex") {
          this.db.query(`UPDATE sessions SET
            lines_added = (SELECT COALESCE(sessions.lines_added,0) + COALESCE(SUM(lines_added),0) FROM subagent_runs r WHERE r.session_id = sessions.id),
            lines_removed = (SELECT COALESCE(sessions.lines_removed,0) + COALESCE(SUM(lines_removed),0) FROM subagent_runs r WHERE r.session_id = sessions.id) WHERE id = ?`).run(id);
        }
      }
      for (const [key, n] of this.issues) {
        const [source, issue] = key.split("\u0000");
        this.db.query("INSERT INTO parse_issues (source,issue,n) VALUES (?,?,?) ON CONFLICT(source,issue) DO UPDATE SET n = MAX(n, excluded.n)").run(source!, issue!, n);
      }
    })();
  }
}

type ClaudeParsedFacts = import("./types.ts").SessionFacts;

export interface ImportResult {
  filesSeen: number;
  filesChanged: number;
  skipped?: boolean;
}

function acquireLock(lockPath: string): boolean {
  try {
    const fd = openSync(lockPath, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch {
    try {
      const owner = Number(readFileSync(lockPath, "utf8"));
      process.kill(owner, 0);
      return false;
    } catch {
      unlinkSync(lockPath);
      return acquireLock(lockPath);
    }
  }
}

export async function runImport(databasePath = paths.database): Promise<ImportResult> {
  const db = openDatabase(databasePath);
  const lockPath = join(dirname(databasePath), "import.lock");
  if (!acquireLock(lockPath)) {
    db.close();
    return { filesSeen: 0, filesChanged: 0, skipped: true };
  }
  const run = db.query("INSERT INTO import_runs (started_at) VALUES (?)").run(Date.now()).lastInsertRowid;
  const importer = new Importer(db);
  try {
    await importer.importClaude();
    await importer.applyJournals();
    await importer.importCodex();
    importer.importAgy();
    importer.resolveProjects();
    importer.importT3();
    importer.importOrca();
    importer.repriceUnpriced();
    importer.finalizeSessions();
    db.query("UPDATE import_runs SET finished_at=?, ok=1, files_seen=?, files_changed=? WHERE id=?").run(Date.now(), importer.filesSeen, importer.filesChanged, run);
    return { filesSeen: importer.filesSeen, filesChanged: importer.filesChanged };
  } catch (error) {
    db.query("UPDATE import_runs SET finished_at=?, ok=0, error=? WHERE id=?").run(Date.now(), sanitize(String(error)), run);
    throw error;
  } finally {
    unlinkSync(lockPath);
    db.close();
  }
}
