import { homedir } from "node:os";
import { resolve } from "node:path";
import { paths, PORT } from "../config.ts";
import { openDatabase } from "../db.ts";
import page from "../ui/index.html";
import { Queries, type Filters } from "./queries.ts";
import { readTranscript } from "./transcript.ts";

const db = openDatabase(paths.database);
const queries = new Queries(db);
const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
let importing = false;

function filtersFrom(url: URL): Filters {
  const text = (name: string) => url.searchParams.get(name) || null;
  const number = (name: string, fallback: number) => {
    const value = Number(url.searchParams.get(name));
    return url.searchParams.has(name) && Number.isFinite(value) ? value : fallback;
  };
  return { from: number("from", Date.now() - 30 * 86_400_000), to: number("to", Date.now() + 86_400_000), source: text("source"), project: text("project"), model: text("model"), origin: text("origin"), effort: text("effort") };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function startImport(): boolean {
  if (importing) return false;
  importing = true;
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../ingest/cli.ts")], { stdout: "ignore", stderr: "ignore" });
  child.exited.finally(() => {
    importing = false;
  });
  return true;
}

function handle(request: Request): Response | Promise<Response> {
  // Refusing unknown Host headers stops other websites reaching this server through DNS rebinding.
  if (!allowedHosts.has(request.headers.get("host") ?? "")) return new Response("Forbidden", { status: 403 });
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\//, "");
  if (request.method === "POST") {
    if (path !== "refresh" || request.headers.get("x-dashboard") !== "1") return new Response("Forbidden", { status: 403 });
    return json({ started: startImport() });
  }
  const f = filtersFrom(url);
  switch (path) {
    case "options": return json(queries.options());
    case "status": return json({ ...queries.status(), importing });
    case "overview": return json(queries.overview(f));
    case "cost": return json(queries.cost(f));
    case "tools": return json(queries.tools(f));
    case "failures": return json(queries.failures(f, url.searchParams.get("hideExits") === "1"));
    case "delegation": return json(queries.delegation(f));
    case "context": return json(queries.context(f));
    case "output": return json(queries.output(f));
    case "health": return json(queries.health());
    case "sessions": return json(queries.sessions(f, url.searchParams.get("sort") ?? "started", url.searchParams.get("dir") ?? "desc", Number(url.searchParams.get("page") ?? 0)));
  }
  const detail = /^sessions\/(.+?)(\/transcript)?$/.exec(path);
  if (detail) {
    const id = decodeURIComponent(detail[1]!);
    if (detail[2]) return transcript(id);
    const found = queries.session(id);
    return found ? json(found) : json({ error: "not found" }, 404);
  }
  return json({ error: "not found" }, 404);
}

async function transcript(id: string): Promise<Response> {
  const file = queries.transcriptPath(id);
  if (!file) return json({ available: false, messages: [] });
  const allowedRoots = [paths.claudeProjects, paths.codexSessions, ...paths.agyConversations].map((root) => resolve(root));
  const target = resolve(file);
  if (!allowedRoots.some((root) => target.startsWith(`${root}/`))) return json({ error: "outside session folders" }, 403);
  return json(await readTranscript(target, id.startsWith("codex:") ? "codex" : id.startsWith("agy:") ? "agy" : "claude"));
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  routes: { "/": page, "/api/*": handle },
  fetch: () => new Response("Not found", { status: 404 }),
});

console.log(`Agent Usage Dashboard: ${server.url} (database ${paths.database.replace(homedir(), "~")})`);
