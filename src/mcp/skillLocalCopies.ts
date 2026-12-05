/**
 * Which project skills the client already has as local copies, so `skills/list`
 * can leave them out. SDK-agnostic: `server.ts` passes the client name and the
 * project root in.
 *
 * A client that loads both a synced copy and the MCP entry shows the skill
 * twice, in its slash menu and in the model's context, because the two are not
 * merged by name. The synced copies stay the source for runners and for clients
 * that never call `skills/list`, so the MCP side is the one that gives way.
 * `skills/get` and `skill://` reads are not filtered: a client that asks for a
 * skill by URI still gets it.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readSkillManifest } from '../utils/skillPackage.js';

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
export const SKILL_LOCAL_COPY_PATHS: ReadonlyMap<string, (slug: string) => string> = new Map([
  ['claude-code', (slug: string) => join('.claude', 'skills', slug, 'SKILL.md')],
]);

export type LocalCopyReason = 'client-local-copy' | 'synced-for-unverified-client';

export interface LocalCopyProbe {
  fileExists: (path: string) => boolean;
  /** Slugs the local skill sync has written into this project. */
  syncedSlugs: (projectRoot: string) => readonly string[];
}

const defaultProbe: LocalCopyProbe = {
  fileExists: existsSync,
  // A malformed entry counts as nothing synced, as `readSkillManifest` treats a corrupt file.
  syncedSlugs: (projectRoot) =>
    readSkillManifest(projectRoot).entries.flatMap((entry: { slug?: unknown } | null) =>
      typeof entry?.slug === 'string' ? [entry.slug] : [],
    ),
};

/**
 * A lookup for one `skills/list` request: the reason a slug is left out, or
 * undefined to serve it. With no project root there is nothing local to
 * duplicate. A client whose path is not measured gets every synced slug left
 * out, since it may read any of the mirrors. That includes entries synced with
 * no mirror (`--skill-targets none`): index-reference clients still read those
 * from `.agentteams/skills/`, so leaving them out favours no duplicate over
 * a client that might have no copy.
 */
export function localSkillCopies(
  projectRoot: string | undefined,
  clientName: string | undefined,
  probe: LocalCopyProbe = defaultProbe,
): (slug: string) => LocalCopyReason | undefined {
  if (!projectRoot) return () => undefined;

  const localPath = clientName === undefined ? undefined : SKILL_LOCAL_COPY_PATHS.get(clientName);
  if (localPath) {
    return (slug) => (probe.fileExists(join(projectRoot, localPath(slug))) ? 'client-local-copy' : undefined);
  }

  const synced = new Set(probe.syncedSlugs(projectRoot));
  return (slug) => (synced.has(slug) ? 'synced-for-unverified-client' : undefined);
}
