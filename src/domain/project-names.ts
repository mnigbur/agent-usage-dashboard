/** Canonical name → earlier names of the same Project, as projectAliases in config.json holds them. */
export type ProjectAliases = Record<string, string[]>;

/**
 * Merges Project names that mean the same Project: listed earlier names, and names that differ only in case.
 * Built from every name in use with how often it occurs, so a case-only variant takes the most used spelling.
 */
export class ProjectNames {
  private readonly byLower = new Map<string, string>();

  constructor(aliases: ProjectAliases, inUse: Array<{ name: string; n: number }>) {
    const counts = new Map<string, Map<string, number>>();
    for (const { name, n } of inUse) {
      const spellings = counts.get(name.toLowerCase()) ?? new Map<string, number>();
      spellings.set(name, (spellings.get(name) ?? 0) + n);
      counts.set(name.toLowerCase(), spellings);
    }
    for (const [lower, spellings] of counts) {
      this.byLower.set(lower, [...spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0]);
    }
    // Listed names win over whatever spelling is most used.
    for (const [canonical, earlier] of Object.entries(aliases)) {
      for (const name of [canonical, ...earlier]) this.byLower.set(name.toLowerCase(), canonical);
    }
  }

  project(name: string): string {
    return this.byLower.get(name.toLowerCase()) ?? name;
  }

  /** A pull request's `owner/name`, with the owner lowercased and the name merged like a Project. */
  repository(full: string): string {
    const slash = full.lastIndexOf("/");
    if (slash < 0) return this.project(full);
    return `${full.slice(0, slash).toLowerCase()}/${this.project(full.slice(slash + 1))}`;
  }
}
