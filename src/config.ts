import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A place where a tool puts the checkouts it manages; see checkoutLayoutsAbout in config.json. */
export interface CheckoutLayout {
  path: string;
  worktree: boolean;
}

/** A folder whose Sessions count as one Project; see projectFoldersAbout in config.json. */
export interface ProjectFolder {
  project: string;
  path: string;
  /** Repositories inside count toward this Project too, instead of being their own. */
  includeRepositories: boolean;
}

type ProjectFolderEntry = string | { path: string; includeRepositories?: boolean };

export interface Settings {
  sources: {
    claude: { projects: string };
    codex: { sessions: string; state: string; history: string };
    antigravity: { conversations: string | string[]; summaries: string; history: string };
    orca: { sessions: string; orchestration: string };
    t3: { state: string };
  };
  checkoutLayouts: Record<string, CheckoutLayout | null>;
  projectAliases: Record<string, string[]>;
  projectFolders: Record<string, ProjectFolderEntry[] | null>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Merges `override` over `base` key by key; arrays and other values replace, null removes. */
export function mergeSettings(base: unknown, override: unknown): unknown {
  if (!isObject(base) || !isObject(override)) return override === undefined ? base : override;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) merged[key] = mergeSettings(base[key], value);
  return merged;
}

const repoRoot = join(import.meta.dir, "..");

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
}

/** config.json, with config.local.json (or the file AGENT_USAGE_DASHBOARD_CONFIG names) merged over it. */
export function loadSettings(): Settings {
  const localPath = process.env.AGENT_USAGE_DASHBOARD_CONFIG ?? join(repoRoot, "config.local.json");
  const base = readJson(join(repoRoot, "config.json"));
  return (existsSync(localPath) ? mergeSettings(base, readJson(localPath)) : base) as Settings;
}

export const settings = loadSettings();

const home = process.env.AGENT_USAGE_DASHBOARD_HOME ?? homedir();

/** Expands a leading ~ to the home folder the sources are read from. */
export const expandHome = (path: string, base = home) => (path === "~" ? base : path.startsWith("~/") ? join(base, path.slice(2)) : path);

const { claude, codex, antigravity, orca, t3 } = settings.sources;

export const paths = {
  home,
  claudeProjects: expandHome(claude.projects),
  codexSessions: expandHome(codex.sessions),
  codexState: expandHome(codex.state),
  codexHistory: expandHome(codex.history),
  agyConversations: [antigravity.conversations].flat().map((path) => expandHome(path)),
  agySummaries: expandHome(antigravity.summaries),
  agyHistory: expandHome(antigravity.history),
  orcaSessions: expandHome(orca.sessions),
  orcaOrchestration: expandHome(orca.orchestration),
  t3State: expandHome(t3.state),
  database:
    process.env.AGENT_USAGE_DASHBOARD_DB ??
    join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "agent-usage-dashboard/dashboard.sqlite"),
};

/** The checkout layouts in use, in the order config lists them. */
export const checkoutLayouts: CheckoutLayout[] = Object.values(settings.checkoutLayouts).filter((layout): layout is CheckoutLayout => layout !== null);

/** Folders outside any repository whose Sessions count as one Project; see projectFoldersAbout in config.json. */
export const readProjectFolders = (configured: Settings["projectFolders"] | undefined): ProjectFolder[] =>
  Object.entries(configured ?? {}).flatMap(([project, folders]) =>
    (folders ?? []).map((entry) => (typeof entry === "string" ? { project, path: entry, includeRepositories: false } : { project, path: entry.path, includeRepositories: entry.includeRepositories ?? false })),
  );

export const projectFolders = readProjectFolders(settings.projectFolders);

export const PORT = Number(process.env.AGENT_USAGE_DASHBOARD_PORT ?? 4317);
