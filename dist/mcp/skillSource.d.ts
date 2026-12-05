import type { McpToolContext } from './context.js';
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
export declare const SKILL_ENTRY_FILE = "SKILL.md";
export declare const SKILL_URI_PREFIX = "skill://";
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
export declare function skillFileUri(slug: string, relativePath: string): string;
/**
 * `skill://<slug>/<path>` → decoded parts, or undefined for anything else.
 * Reads arrive in WHATWG-serialised form (`가이드.md` → `%EA%B0%80…`), so each
 * segment is decoded before it is compared with the stored `relativePath`.
 */
export declare function parseSkillFileUri(uri: string): {
    slug: string;
    relativePath: string;
} | undefined;
/**
 * Per-connection view of the project's skills. The slug → id index is filled by
 * listing, so a read after a list costs one download; a read with no list first
 * walks the pages once to find the slug.
 */
export declare function createProjectSkillCatalog(context: McpToolContext): {
    listPage: (page: number) => Promise<ProjectSkillPage>;
    findBySlug: (slug: string) => Promise<ProjectSkill | undefined>;
    readFile: (slug: string, relativePath: string) => Promise<ProjectSkillFileContent | undefined>;
};
//# sourceMappingURL=skillSource.d.ts.map