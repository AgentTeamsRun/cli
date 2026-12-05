import { downloadSkill, listSkills } from '../api/skill.js';
import type { McpToolContext } from './context.js';
import { resolveToolHeaders } from './localTools.js';

/**
 * Project skills for the MCP Skills extension (SEP-2640), SDK-agnostic: this
 * module turns the skill API into plain records and leaves every MCP envelope to
 * `server.ts`, the only adapter.
 *
 * Scope of the proof of concept:
 * - `PROJECT` skills only — `PERSONAL` skills and platform guides are out.
 * - Text files only. Binary assets are left out of both the manifest and reads,
 *   so a skill that references one serves without it.
 * - Listing reads metadata and the per-file `sha256`/size the API already keeps;
 *   bodies are downloaded only when a file is read (progressive disclosure).
 *
 * The local `.agentteams/skills/` sync is untouched: runners keep using it.
 */

export const SKILL_ENTRY_FILE = 'SKILL.md';
export const SKILL_URI_PREFIX = 'skill://';

/** Largest page the skill list API serves (`paginationQuerySchema`). */
const LIST_PAGE_SIZE = 100;

export interface ProjectSkillFile {
  relativePath: string;
  /** Lowercase hex SHA-256 of the file's raw bytes, as the API stores it. */
  sha256: string;
  sizeBytes: number;
}

export interface ProjectSkill {
  id: string;
  /** Equals the `SKILL.md` frontmatter `name` (the API enforces this on upload). */
  slug: string;
  /** The `SKILL.md` frontmatter `description`, as the API stored it. */
  description: string;
  files: ProjectSkillFile[];
}

export interface ProjectSkillPage {
  skills: ProjectSkill[];
  /** Next API page number, or undefined on the last page. */
  nextPage?: number;
}

export interface ProjectSkillFileContent {
  text: string;
  mimeType: string;
}

/**
 * `skill://<slug>/<path>` with every segment percent-encoded. The API allows
 * spaces, any Unicode, `#` and `?` inside a path segment; encoding them keeps the
 * listed URI a valid one (no query or fragment) that URL parsing leaves as is.
 */
export function skillFileUri(slug: string, relativePath: string): string {
  return `${SKILL_URI_PREFIX}${[slug, ...relativePath.split('/')].map(encodeURIComponent).join('/')}`;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // A raw `%` that is not an escape (`100%.md` sent unencoded) stays literal.
    return segment;
  }
}

/**
 * `skill://<slug>/<path>` → decoded parts, or undefined for anything else.
 * Reads arrive in WHATWG-serialised form (`가이드.md` → `%EA%B0%80…`), so each
 * segment is decoded before it is compared with the stored `relativePath`.
 */
export function parseSkillFileUri(uri: string): { slug: string; relativePath: string } | undefined {
  if (!uri.startsWith(SKILL_URI_PREFIX)) return undefined;
  const segments = uri.slice(SKILL_URI_PREFIX.length).split('/');
  if (segments.length < 2 || segments.some((segment) => segment === '')) return undefined;
  const [slug, ...path] = segments.map(decodeSegment);
  return { slug, relativePath: path.join('/') };
}

/** The fields of `GET /skills` items this module reads (`skillEntitySchema`). */
interface SkillListItem {
  id: string;
  slug: string;
  description: string;
  scope: string;
  archivedAt?: string | null;
  files?: Array<{ relativePath: string; kind: string; sha256: string; sizeBytes: number }>;
}

/** The fields of `GET /skills/:id/download` files this module reads (`skillFileWithContentSchema`). */
interface SkillDownloadFile {
  relativePath: string;
  content?: string;
}

function toProjectSkill(record: SkillListItem): ProjectSkill | undefined {
  if (record.archivedAt || record.scope !== 'PROJECT') return undefined;
  const files: ProjectSkillFile[] = (record.files ?? [])
    .filter((file) => file.kind !== 'BINARY' && typeof file.relativePath === 'string')
    .map((file) => ({ relativePath: file.relativePath, sha256: file.sha256, sizeBytes: file.sizeBytes }));
  if (!files.some((file) => file.relativePath === SKILL_ENTRY_FILE)) return undefined;
  return { id: record.id, slug: record.slug, description: record.description, files };
}

/**
 * Per-connection view of the project's skills. The slug → id index is filled by
 * listing, so a read after a list costs one download; a read with no list first
 * walks the pages once to find the slug.
 */
export function createProjectSkillCatalog(context: McpToolContext) {
  const idBySlug = new Map<string, string>();

  async function listPage(page: number): Promise<ProjectSkillPage> {
    const response = await listSkills(context.apiUrl, context.projectId, await resolveToolHeaders(context), {
      scope: 'PROJECT',
      page,
      pageSize: LIST_PAGE_SIZE,
    });
    const items: SkillListItem[] = Array.isArray(response?.data) ? response.data : [];
    const skills = items
      .map(toProjectSkill)
      .filter((skill: ProjectSkill | undefined): skill is ProjectSkill => skill !== undefined);
    for (const skill of skills) idBySlug.set(skill.slug, skill.id);
    const totalPages = Number(response?.meta?.totalPages ?? page);
    return { skills, ...(page < totalPages ? { nextPage: page + 1 } : {}) };
  }

  async function findBySlug(slug: string): Promise<ProjectSkill | undefined> {
    let page: number | undefined = 1;
    while (page !== undefined) {
      const result: ProjectSkillPage = await listPage(page);
      const match = result.skills.find((skill) => skill.slug === slug);
      if (match) return match;
      page = result.nextPage;
    }
    return undefined;
  }

  async function readFile(slug: string, relativePath: string): Promise<ProjectSkillFileContent | undefined> {
    const id = idBySlug.get(slug) ?? (await findBySlug(slug))?.id;
    if (!id) return undefined;
    const response = await downloadSkill(context.apiUrl, context.projectId, await resolveToolHeaders(context), id);
    const files: SkillDownloadFile[] = response?.data?.files ?? [];
    const file = files.find((entry) => entry.relativePath === relativePath && typeof entry.content === 'string');
    if (file?.content === undefined) return undefined;
    return { text: file.content, mimeType: relativePath.endsWith('.md') ? 'text/markdown' : 'text/plain' };
  }

  return { listPage, findBySlug, readFile };
}
