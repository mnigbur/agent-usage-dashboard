import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { expandHome, type CheckoutLayout, type ProjectFolder } from "../config.ts";

export interface ProjectResolution {
  project: string;
  worktree: string | null;
}

export interface GitProbe {
  /** Top of the main checkout for a directory that still exists inside a repository. */
  repositoryRoot(cwd: string): string | null;
  remoteName(root: string): string | null;
}

export const realGit: GitProbe = {
  repositoryRoot(cwd) {
    if (!existsSync(cwd)) return null;
    const result = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { stderr: "ignore" });
    if (!result.success) return null;
    const dir = result.stdout.toString().trim();
    return dir.endsWith("/.git") ? dirname(dir) : null;
  },
  remoteName(root) {
    const result = Bun.spawnSync(["git", "-C", root, "remote", "get-url", "origin"], { stderr: "ignore" });
    if (!result.success) return null;
    const url = result.stdout.toString().trim().replace(/\.git$/, "").replace(/\/$/, "");
    return url ? (url.split(/[/:]/).pop() ?? null) : null;
  },
};

/** A checkout layout turned into a matcher for working directories. */
export interface CompiledLayout {
  pattern: RegExp;
  worktree: boolean;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Turns a configured path into a matcher for it and everything below: {root} captures the enclosing repository folder, {project} one folder named after it, * any one folder. */
function compilePath(path: string, home: string): RegExp {
  let source = "^";
  for (const part of expandHome(path, home).split(/(\{root\}|\{project\}|\*)/)) {
    if (part === "{root}") source += "(?<root>.*?)";
    else if (part === "{project}") source += "(?<project>[^/]+)";
    else if (part === "*") source += "[^/]+";
    else source += escapeRegExp(part);
  }
  return new RegExp(`${source}(?:/|$)`);
}

export function compileLayout(layout: CheckoutLayout, home: string): CompiledLayout {
  return { pattern: compilePath(layout.path, home), worktree: layout.worktree };
}

/** The first layout that holds `cwd`, yielding the repository's folder or just its name. */
function managedCheckout(cwd: string, layouts: CompiledLayout[]): { root?: string; name?: string; isWorktree: boolean } | null {
  for (const layout of layouts) {
    const groups = layout.pattern.exec(cwd)?.groups;
    if (!groups) continue;
    if (groups.root) return { root: groups.root, isWorktree: layout.worktree };
    if (groups.project) return { name: groups.project, isWorktree: layout.worktree };
  }
  return null;
}

/** Decides which Project a working directory belongs to, including directories that have since been deleted. */
export class ProjectResolver {
  private readonly nameByLower = new Map<string, string>();
  private readonly knownRoots = new Map<string, string>();

  private readonly layouts: CompiledLayout[];
  private readonly folders: Array<{ project: string; pattern: RegExp; includeRepositories: boolean }>;

  constructor(private readonly home: string, private readonly git: GitProbe, knownRepositoryRoots: string[], layouts: CheckoutLayout[], folders: ProjectFolder[] = []) {
    this.layouts = layouts.map((layout) => compileLayout(layout, home));
    this.folders = folders.map(({ project, path, includeRepositories }) => ({ project, pattern: compilePath(path, home), includeRepositories }));
    for (const root of knownRepositoryRoots) this.learn(root);
  }

  private learn(root: string): string {
    const known = this.knownRoots.get(root);
    if (known) return known;
    const raw = this.git.remoteName(root) ?? basename(root);
    const canonical = this.nameByLower.get(raw.toLowerCase()) ?? raw;
    this.nameByLower.set(raw.toLowerCase(), canonical);
    this.nameByLower.set(basename(root).toLowerCase(), canonical);
    this.knownRoots.set(root, canonical);
    return canonical;
  }

  private enclosingKnownRoot(cwd: string): string | null {
    let best: string | null = null;
    for (const root of this.knownRoots.keys()) {
      if ((cwd === root || cwd.startsWith(`${root}/`)) && (best === null || root.length > best.length)) best = root;
    }
    return best;
  }

  /** The Project of a configured folder that also takes in the repositories inside it. */
  folderOverRepositories(cwd: string): string | null {
    return this.folders.find(({ pattern, includeRepositories }) => includeRepositories && pattern.test(cwd))?.project ?? null;
  }

  resolve(cwd: string): ProjectResolution {
    const override = this.folderOverRepositories(cwd);
    if (override) return { project: override, worktree: null };
    const managed = managedCheckout(cwd, this.layouts);
    const worktree = managed?.isWorktree ? cwd : null;
    if (managed?.root) {
      const root = this.git.repositoryRoot(managed.root) ?? managed.root;
      return { project: this.learn(root), worktree };
    }
    if (managed?.name) {
      const fromGit = this.git.repositoryRoot(cwd);
      if (fromGit) return { project: this.learn(fromGit), worktree };
      const known = this.nameByLower.get(managed.name.toLowerCase());
      if (known) return { project: known, worktree };
      if (managed.isWorktree) return { project: managed.name, worktree };
    }
    const root = this.git.repositoryRoot(cwd);
    if (root) return { project: this.learn(root), worktree: null };
    const enclosing = this.enclosingKnownRoot(cwd);
    if (enclosing) return { project: this.knownRoots.get(enclosing)!, worktree: null };
    const folder = this.folders.find(({ pattern }) => pattern.test(cwd));
    if (folder) return { project: folder.project, worktree: null };
    return { project: cwd.replace(this.home, "~"), worktree: null };
  }
}
