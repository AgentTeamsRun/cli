/**
 * Clients (MCP `clientInfo.name`) whose local skill path is measured, mapped to
 * the entry file they load for a slug, relative to the project root. For these
 * the file itself decides: a manifest entry without that file means the client
 * has no copy (the `.claude/` mirror is written only where `.claude/` exists).
 * Add a client only after measuring which directory it reads.
 *
 * - `claude-code`: 2.1.337 loads `.claude/skills/<slug>/SKILL.md` and lists it
 *   next to the MCP entry rather than merging them (measured 2026-12-05).
 */
export declare const SKILL_LOCAL_COPY_PATHS: ReadonlyMap<string, (slug: string) => string>;
export type LocalCopyReason = 'client-local-copy' | 'synced-for-unverified-client';
export interface LocalCopyProbe {
    fileExists: (path: string) => boolean;
    /** Slugs the local skill sync has written into this project. */
    syncedSlugs: (projectRoot: string) => readonly string[];
}
/**
 * A lookup for one `skills/list` request: the reason a slug is left out, or
 * undefined to serve it. With no project root there is nothing local to
 * duplicate. A client whose path is not measured gets every synced slug left
 * out, since it may read any of the mirrors. That includes entries synced with
 * no mirror (`--skill-targets none`): index-reference clients still read those
 * from `.agentteams/skills/`, so leaving them out favours no duplicate over
 * a client that might have no copy.
 */
export declare function localSkillCopies(projectRoot: string | undefined, clientName: string | undefined, probe?: LocalCopyProbe): (slug: string) => LocalCopyReason | undefined;
//# sourceMappingURL=skillLocalCopies.d.ts.map