import { createRequire } from 'node:module';
import type { ToolProfile } from '@agentteams/context-tools';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  inputRequired,
  inputResponse,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { SkillsExtension, type Skill, type SkillSource } from '@modelcontextprotocol/server/ext/skills';
import { resolveSessionRunnerType } from '../utils/agentIdentity.js';
import { handleError } from '../utils/errors.js';
import { resolveMcpToolContext, type McpToolContext } from './context.js';
import {
  advertisesFormElicitation,
  classifyDeleteConfirmation,
  decideDeleteConfirmation,
  deleteConfirmationRequest,
  deleteRejectionMessage,
  DELETE_CONFIRMATION_KEY,
} from './deleteConfirmation.js';
import { getResourceSpecs } from './resources.js';
import { localSkillCopies } from './skillLocalCopies.js';
import { getProfileToolSpecs } from './catalog.js';
import {
  createProjectSkillCatalog,
  parseSkillFileUri,
  skillFileUri,
  SKILL_ENTRY_FILE,
  SKILL_URI_PREFIX,
  type ProjectSkill,
} from './skillSource.js';
import { createCliContextToolsClient } from './tools.js';
import { parseToolProfile } from './toolProfile.js';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { version: string };

export const MCP_SERVER_NAME = '@agentteams/cli';

/**
 * Cache hints for the 2026-07-28 results that cannot change while this process
 * lives: the tool and resource-template catalogs are fixed by the CLI version
 * and tool profile at startup, and nothing sends list-changed notifications.
 * `private`, not `public`: stdio has no shared cache to benefit, and it spares
 * re-proving that no project binding leaks into these results.
 * `resources/read` is deliberately absent — it carries project data, so it keeps
 * the SDK default (`ttlMs: 0`, `private`). 2025-era responses are untouched.
 */
const STATIC_LIST_CACHE_HINT = { ttlMs: 3_600_000, cacheScope: 'private' } as const;
export const MCP_CACHE_HINTS = {
  'server/discover': STATIC_LIST_CACHE_HINT,
  'tools/list': STATIC_LIST_CACHE_HINT,
  'resources/templates/list': STATIC_LIST_CACHE_HINT,
};

/**
 * Build one MCP server instance. `serveStdio` calls this per connection (and
 * per discarded `server/discover` probe), so it must stay side-effect free
 * apart from stderr diagnostics.
 *
 * This module is the only place allowed to import the MCP SDK or assemble MCP
 * response envelopes: domain handlers stay SDK-agnostic so upgrading the
 * pinned beta only touches this adapter.
 */
export function createMcpServer(
  context: McpToolContext,
  version: string = pkg.version,
  toolProfile: ToolProfile = 'full',
): McpServer {
  // Tools (read + document writes) plus single-entity resource templates.
  // Prompts and Extensions stay out of scope.
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version },
    { capabilities: { tools: {}, resources: {} }, cacheHints: MCP_CACHE_HINTS },
  );
  registerTools(server, context, toolProfile);
  registerResources(server, context, toolProfile);
  attachProjectSkills(server, context, toolProfile);
  return server;
}

const SKILL_READ_TOOL_NAME = 'agentteams_skill_get';

/**
 * SEP-2640 / Agent Skills rules that are stricter than the skill API's. The
 * slug doubles as the frontmatter `name`, so a slug the API accepts but the
 * spec forbids (`a--b`) cannot be served; a long description is shortened.
 */
const SKILL_NAME_PATTERN = /^[\da-z]+(?:-[\da-z]+)*$/;
const SKILL_NAME_MAX_LENGTH = 64;
const SKILL_DESCRIPTION_MAX_CHARACTERS = 1024;
/** A `skills/list` cursor is the API page number; see `attachProjectSkills`. */
const SKILL_LIST_CURSOR_PATTERN = /^[1-9]\d*$/;

/** Why the spec cannot carry this skill, or undefined when it can. */
function unservableSkillReason(skill: ProjectSkill): string | undefined {
  if (skill.slug.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME_PATTERN.test(skill.slug)) {
    return 'slug is not a valid Agent Skills name (lowercase letters, digits and single hyphens, at most 64)';
  }
  if (skill.description.trim() === '') return 'description is empty';
  return undefined;
}

/** At most 1024 Unicode characters, cut on a code point boundary with a trailing ellipsis. */
function fitDescription(description: string): string {
  const characters = Array.from(description);
  if (characters.length <= SKILL_DESCRIPTION_MAX_CHARACTERS) return description;
  return `${characters.slice(0, SKILL_DESCRIPTION_MAX_CHARACTERS - 1).join('')}…`;
}

/**
 * Serve project skills through the experimental Skills extension (SEP-2640),
 * gated like resources: only profiles that already expose skill reads get it.
 * Skills are not tools, so the tool catalog and its size budget are unchanged.
 * Cache hints stay at the extension default (`ttlMs: 0`, `private`) because the
 * entries are project data.
 *
 * Entries are checked here rather than left to the extension, which would drop
 * an invalid skill from `skills/list` and fail `skills/get` with an internal
 * error: a skill the spec cannot carry is left out on purpose (with a stderr
 * diagnostic) and `skills/get` reports it as not found.
 *
 * `skills/list` also leaves out skills the client already has as local synced
 * copies (`skillLocalCopies.ts`); `skills/get` and file reads still serve them.
 *
 * Cursors are API page numbers over a list ordered by `updatedAt`, so a skill
 * edited while a client pages through more than one page (over 100 skills) can
 * be skipped or repeated. Acceptable for the proof of concept.
 */
function attachProjectSkills(server: McpServer, context: McpToolContext, toolProfile: ToolProfile): void {
  const exposesSkills = getProfileToolSpecs(toolProfile).readTools.some(({ name }) => name === SKILL_READ_TOOL_NAME);
  if (!exposesSkills) return;

  const catalog = createProjectSkillCatalog(context);
  // Failures surface as a JSON-RPC error for that one request; the connection survives.
  const translated = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw new Error(handleError(error, { apiUrl: context.apiUrl }));
    }
  };
  const toEntry = (skill: ProjectSkill): Skill | undefined => {
    const reason = unservableSkillReason(skill);
    if (reason) {
      writeDiagnostic(`skills: not serving "${skill.slug}" over MCP: ${reason}`);
      return undefined;
    }
    return {
      uri: skillFileUri(skill.slug, SKILL_ENTRY_FILE),
      frontmatter: { name: skill.slug, description: fitDescription(skill.description) },
      resources: skill.files.map((file) => ({
        uri: skillFileUri(skill.slug, file.relativePath),
        digest: `sha256:${file.sha256}`,
        size: file.sizeBytes,
      })),
    };
  };

  /**
   * Drop entries the client already loads from a local copy (they would show
   * twice; see `skillLocalCopies.ts`). Runs on validated entries only, so an
   * unservable slug never reaches the file probe. One diagnostic line per call.
   */
  const withoutLocalCopies = (entries: Skill[], lookup: ReturnType<typeof localSkillCopies>): Skill[] => {
    const omitted = new Map<string, string[]>();
    const kept = entries.filter(({ frontmatter: { name } }) => {
      const reason = lookup(name);
      if (reason) omitted.set(reason, [...(omitted.get(reason) ?? []), name]);
      return reason === undefined;
    });
    for (const [reason, names] of omitted) {
      writeDiagnostic(`skills: not listing ${names.length} (${reason}): ${names.join(', ')}`);
    }
    return kept;
  };

  const source: SkillSource = {
    list: async ({ cursor }, ctx) => {
      if (cursor !== undefined && !SKILL_LIST_CURSOR_PATTERN.test(cursor)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid skills/list cursor: ${cursor}`);
      }
      return translated(async () => {
        const result = await catalog.listPage(cursor === undefined ? 1 : Number(cursor));
        const entries = result.skills.map(toEntry).filter((entry): entry is Skill => entry !== undefined);
        return {
          skills: withoutLocalCopies(entries, localSkillCopies(context.projectRoot, describeClient(server, ctx).name)),
          ...(result.nextPage ? { nextCursor: String(result.nextPage) } : {}),
        };
      });
    },
    get: (uri) =>
      translated(async () => {
        const parsed = parseSkillFileUri(uri);
        if (!parsed || parsed.relativePath !== SKILL_ENTRY_FILE) return undefined;
        const skill = await catalog.findBySlug(parsed.slug);
        return skill ? toEntry(skill) : undefined;
      }),
    read: (uri) =>
      translated(async () => {
        const parsed = parseSkillFileUri(uri);
        return parsed ? catalog.readFile(parsed.slug, parsed.relativePath) : undefined;
      }),
  };

  new SkillsExtension({
    source,
    baseUri: SKILL_URI_PREFIX,
    onWarning: ({ path, message }) => writeDiagnostic(`skills warning ${path}: ${message}`),
  }).attach(server);
}

/**
 * The single `registerTool` loop — tool envelopes are assembled only here.
 *
 * Read specs come from the shared `@agentteams/context-tools` package; local and
 * write specs are CLI-local by design (see `localTools.ts` / `writeTools.ts`).
 * All three are flattened to the same `(args) => unknown` shape first so there
 * is still exactly one loop.
 */
function registerTools(server: McpServer, context: McpToolContext, toolProfile: ToolProfile): void {
  const client = createCliContextToolsClient(context);
  const profileSpecs = getProfileToolSpecs(toolProfile);
  const readAnnotations = { readOnlyHint: true, destructiveHint: false };
  const readTools = profileSpecs.readTools.map((spec) => ({
    ...spec,
    annotations: readAnnotations,
    deleteConfirmation: undefined,
    invoke: (args: Record<string, unknown>) => spec.handler(args, client),
  }));
  const localTools = profileSpecs.localTools.map((spec) => ({
    ...spec,
    annotations: readAnnotations,
    deleteConfirmation: undefined,
    invoke: (args: Record<string, unknown>) => spec.handler(args, context),
  }));
  const writeTools = profileSpecs.writeTools.map((spec) => ({
    ...spec,
    annotations: { readOnlyHint: false, destructiveHint: spec.destructiveHint },
    invoke: (args: Record<string, unknown>) => spec.handler(args, context),
  }));

  for (const spec of [...readTools, ...localTools, ...writeTools]) {
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: spec.annotations,
      },
      async (args: unknown, ctx: ServerContext) => {
        if (spec.deleteConfirmation) {
          const gate = confirmDelete(server, ctx, spec.name, args as Record<string, unknown>, spec.deleteConfirmation);
          if (gate) return gate;
        }
        try {
          // The SDK has already validated `args` against `spec.inputSchema`
          // before this callback runs, so the record cast is safe.
          const result = await spec.invoke(args as Record<string, unknown>);
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (error) {
          // API failures are reported as a tool error so the connection survives.
          return {
            content: [{ type: 'text' as const, text: handleError(error, { apiUrl: context.apiUrl }) }],
            isError: true,
          };
        }
      },
    );
  }
}

/**
 * The delete confirmation gate (`deleteConfirmation.ts` decides when and how).
 * Returns the result to send instead of running the handler, or undefined to
 * let the delete run: gate off, or the person accepted with `confirm: true`.
 *
 * MRTR only — `inputRequired` round trips on 2026-07-28 and the SDK's legacy
 * shim turns the same return into `elicitation/create` on 2025-11-25.
 */
function confirmDelete(
  server: McpServer,
  ctx: ServerContext,
  toolName: string,
  args: Record<string, unknown>,
  { targetArg }: { targetArg: string },
) {
  const client = describeClient(server, ctx);
  const decision = decideDeleteConfirmation({
    elicitationFormAdvertised: advertisesFormElicitation(client.capabilities),
    isRunnerSession: resolveSessionRunnerType() !== undefined,
    clientName: client.name,
  });
  if (!decision.confirm) {
    writeDiagnostic(`delete confirmation off tool=${toolName} reason=${decision.reason}`);
    return undefined;
  }

  const response = inputResponse(ctx.mcpReq.inputResponses, DELETE_CONFIRMATION_KEY);
  if (response.kind === 'missing') {
    writeDiagnostic(`delete confirmation requested tool=${toolName}`);
    return inputRequired({
      inputRequests: {
        [DELETE_CONFIRMATION_KEY]: inputRequired.elicit(deleteConfirmationRequest(toolName, String(args[targetArg]))),
      },
    });
  }
  const outcome = classifyDeleteConfirmation(response);
  writeDiagnostic(`delete confirmation outcome tool=${toolName} outcome=${outcome}`);
  if (outcome === 'accepted') return undefined;
  return { content: [{ type: 'text' as const, text: deleteRejectionMessage(outcome) }], isError: true };
}

/** The first protocol revision that carries client identity in a per-request envelope. */
const MODERN_PROTOCOL_VERSION = '2026-07-28';

/**
 * The client's capabilities and name, read from where this connection's era
 * keeps them, as the SDK's own input-request check does: the per-request
 * envelope on 2026-07-28, the `initialize` handshake before it. Choosing by
 * envelope presence instead would let a legacy client's stray `_meta` keys
 * disagree with the capabilities the SDK shim enforces.
 */
function describeClient(server: McpServer, ctx: ServerContext): { capabilities: unknown; name: string | undefined } {
  const modern = (server.server.getNegotiatedProtocolVersion() ?? '') >= MODERN_PROTOCOL_VERSION;
  if (modern) {
    const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
    const info = envelope?.[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined;
    return {
      capabilities: envelope?.[CLIENT_CAPABILITIES_META_KEY],
      name: typeof info?.name === 'string' ? info.name : undefined,
    };
  }
  return { capabilities: server.server.getClientCapabilities(), name: server.server.getClientVersion()?.name };
}

/**
 * The single `registerResource` loop — resource envelopes and JSON-RPC error
 * mapping live only here. Every template hides enumeration (`list: undefined`):
 * entity listing is the search/list tools' job, and a full dump would be
 * unbounded.
 */
function registerResources(server: McpServer, context: McpToolContext, toolProfile: ToolProfile): void {
  const includedReadTools = new Set(getProfileToolSpecs(toolProfile).readTools.map(({ name }) => name));
  for (const spec of getResourceSpecs().filter(({ toolName }) => includedReadTools.has(toolName))) {
    server.registerResource(
      spec.name,
      new ResourceTemplate(spec.uriTemplate, { list: undefined }),
      {
        title: spec.title,
        description: spec.description,
        mimeType: 'application/json',
      },
      async (uri, variables) => {
        try {
          const result = await spec.handler(normalizeVariables(variables), context);
          return {
            contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(result) }],
          };
        } catch (error) {
          // Unlike tools (isError envelope), resource failures surface as
          // JSON-RPC errors: rethrow with the translated message and let the
          // SDK build the error frame — the connection itself survives.
          throw new Error(handleError(error, { apiUrl: context.apiUrl }));
        }
      },
    );
  }
}

/** The SDK hands template variables as `string | string[]`; specs expect plain strings. */
function normalizeVariables(variables: Record<string, string | string[]>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(variables)) {
    normalized[key] = Array.isArray(value) ? (value[0] ?? '') : value;
  }
  return normalized;
}

/**
 * Start the stdio MCP server. stdout is reserved for JSON-RPC frames, so every
 * diagnostic goes to stderr.
 */
export async function startMcpServer(options: Record<string, unknown> = {}): Promise<StdioServerHandle> {
  // 프로필 오류는 자격 증명 확인이나 stdio 프레임보다 먼저 결정적으로 거부한다.
  const toolProfile = parseToolProfile(options.toolProfile);
  // Startup still resolves once — that is where the `${VAR}` and project-binding
  // refusals must happen, before a single tool is advertised. What changed is
  // that the credential inside the context can now be re-resolved per request.
  const context = await resolveMcpToolContext(options);

  writeDiagnostic(
    `serving stdio (cli ${pkg.version}) apiUrl=${context.apiUrl} projectId=${context.projectId} toolProfile=${toolProfile}`,
  );

  return serveStdio((ctx) => {
    // The era tells us whether the client negotiated the modern
    // (`server/discover`) or legacy (`initialize`) revision — the key
    // observation this spike has to record.
    writeDiagnostic(`connection era=${ctx.era}`);
    return createMcpServer(context, pkg.version, toolProfile);
  });
}

function writeDiagnostic(message: string): void {
  process.stderr.write(`[agentteams mcp] ${message}\n`);
}
