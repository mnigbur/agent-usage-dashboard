import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS imported_files (
  path TEXT PRIMARY KEY, source TEXT NOT NULL, signature TEXT NOT NULL, imported_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, native_id TEXT NOT NULL, transcript_path TEXT,
  title TEXT, cwd TEXT, project TEXT, worktree TEXT, git_branch TEXT, origin TEXT, version TEXT, primary_model TEXT,
  started_at INTEGER, ended_at INTEGER, active_ms INTEGER DEFAULT 0,
  turns INTEGER DEFAULT 0, slash_commands INTEGER DEFAULT 0, assistant_messages INTEGER DEFAULT 0, has_reply INTEGER DEFAULT 0,
  thinking_blocks INTEGER DEFAULT 0, thinking_ms INTEGER DEFAULT 0, peak_context INTEGER DEFAULT 0,
  recorded_cost REAL, cost REAL DEFAULT 0, cost_is_estimated INTEGER DEFAULT 1,
  api_ms INTEGER, tool_ms INTEGER, lines_added INTEGER, lines_removed INTEGER, t3_thread_id TEXT, orca_thread_id TEXT
);
CREATE INDEX IF NOT EXISTS sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project);
CREATE TABLE IF NOT EXISTS session_models (session_id TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY (session_id, model));
CREATE TABLE IF NOT EXISTS subagent_runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_id TEXT, source TEXT NOT NULL, kind TEXT NOT NULL, agent_type TEXT,
  spawn_depth INTEGER, outcome TEXT DEFAULT 'unknown', started_at INTEGER, ended_at INTEGER, lines_added INTEGER DEFAULT 0, lines_removed INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS subagent_session ON subagent_runs(session_id);
CREATE TABLE IF NOT EXISTS usage (
  key TEXT PRIMARY KEY, file TEXT NOT NULL, session_id TEXT NOT NULL, subagent_id TEXT, ts INTEGER NOT NULL, model TEXT NOT NULL,
  uncached_input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, thinking INTEGER NOT NULL,
  est_cost REAL NOT NULL, cost REAL NOT NULL, effort TEXT
);
CREATE INDEX IF NOT EXISTS usage_file ON usage(file);
CREATE INDEX IF NOT EXISTS usage_session ON usage(session_id);
CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);
CREATE INDEX IF NOT EXISTS usage_effort ON usage(effort);
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY, file TEXT NOT NULL, session_id TEXT NOT NULL, subagent_id TEXT, ts INTEGER NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL,
  detail TEXT, mcp_server TEXT, duration_ms INTEGER, outcome TEXT NOT NULL, failure_kind TEXT, exit_code INTEGER, error_text TEXT, git_actions TEXT
);
CREATE INDEX IF NOT EXISTS tool_file ON tool_calls(file);
CREATE INDEX IF NOT EXISTS tool_session ON tool_calls(session_id);
CREATE INDEX IF NOT EXISTS tool_ts ON tool_calls(ts);
CREATE TABLE IF NOT EXISTS events (
  rowid INTEGER PRIMARY KEY, file TEXT NOT NULL, session_id TEXT NOT NULL, subagent_id TEXT, ts INTEGER NOT NULL, kind TEXT NOT NULL, subkind TEXT,
  detail TEXT, tokens_before INTEGER, tokens_after INTEGER, duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS events_file ON events(file);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS stop_reasons (file TEXT NOT NULL, session_id TEXT NOT NULL, ts INTEGER NOT NULL, reason TEXT NOT NULL, n INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS stop_file ON stop_reasons(file);
CREATE TABLE IF NOT EXISTS prs (
  url TEXT PRIMARY KEY, session_id TEXT, t3_thread_id TEXT, repository TEXT, number INTEGER, state TEXT, merged_at INTEGER, linked_at INTEGER,
  additions INTEGER, deletions INTEGER
);
CREATE TABLE IF NOT EXISTS project_map (cwd TEXT PRIMARY KEY, project TEXT NOT NULL, worktree TEXT);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, title TEXT, parent_id TEXT, relationship TEXT, provider TEXT, created_at INTEGER, orchestrator TEXT NOT NULL DEFAULT 't3'
);
CREATE TABLE IF NOT EXISTS orca_workers (
  id TEXT PRIMARY KEY, thread_id TEXT, parent_thread_id TEXT, title TEXT, status TEXT, depth INTEGER, started_at INTEGER, completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS t3_subagents (id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT, status TEXT, started_at INTEGER, completed_at INTEGER);
CREATE TABLE IF NOT EXISTS import_runs (
  id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, ok INTEGER, files_seen INTEGER, files_changed INTEGER, error TEXT
);
CREATE TABLE IF NOT EXISTS parse_issues (source TEXT NOT NULL, issue TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (source, issue));
`;

export function openDatabase(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 15000; PRAGMA synchronous = NORMAL;");
  db.exec(SCHEMA);
  return db;
}

/** A Source's live database, opened so that the dashboard can never change it. */
export function openReadOnly(path: string): Database {
  const db = new Database(path, { readonly: true });
  db.exec("PRAGMA busy_timeout = 15000; PRAGMA query_only = ON;");
  return db;
}
