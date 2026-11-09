/** Reads Orca's agent session records, which tie an Orca chat to the native Sessions it ran. */

const SOURCE_BY_PROVIDER: Record<string, string> = { claude: "claude", codex: "codex", antigravity: "agy" };

export interface OrcaRecord {
  sessionId: string;
  title: string | null;
  provider: string | null;
  createdAt: number | null;
  /** Dashboard Session ids (such as "claude:<uuid>"), oldest first: a /clear or resume adds one. */
  native: string[];
  forkedFrom: string | null;
  /** The chat this one replaced through /clear. Filled in by the caller from the other side of the link. */
  clearedFrom: string | null;
  replacedBy: string | null;
}

export function parseOrcaRecord(json: string): OrcaRecord | null {
  let r: any;
  try {
    r = JSON.parse(json);
  } catch {
    return null;
  }
  if (!r || typeof r.sessionId !== "string") return null;
  const native: string[] = [];
  for (const link of Array.isArray(r.providerHandleChain) ? r.providerHandleChain : []) {
    const handle = link?.handle ?? {};
    const source = SOURCE_BY_PROVIDER[handle.provider ?? handle.agent ?? r.provider];
    const id = handle.nativeId ?? handle.sessionId ?? handle.threadId;
    if (source && typeof id === "string" && !native.includes(`${source}:${id}`)) native.push(`${source}:${id}`);
  }
  return {
    sessionId: r.sessionId,
    title: typeof r.conversationName === "string" ? r.conversationName : null,
    provider: typeof r.provider === "string" ? r.provider : null,
    createdAt: typeof r.createdAt === "number" ? r.createdAt : null,
    native,
    forkedFrom: typeof r.forkedFrom?.sessionId === "string" ? r.forkedFrom.sessionId : null,
    clearedFrom: null,
    replacedBy: typeof r.conversationCommand?.replacementSessionId === "string" ? r.conversationCommand.replacementSessionId : null,
  };
}

/** Orca writes SQLite datetime('now') text, which is UTC without a zone marker. */
export function orcaTime(text: string | null | undefined): number | null {
  if (!text) return null;
  const ms = Date.parse(`${text.replace(" ", "T")}${/Z|[+-]\d\d:?\d\d$/.test(text) ? "" : "Z"}`);
  return Number.isNaN(ms) ? null : ms;
}

export const orcaThreadId = (sessionId: string) => `orca:${sessionId}`;
