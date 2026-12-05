import { describe, it, expect, afterEach, beforeEach, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import type { ToolProfile } from '@agentteams/context-tools';
import { createMcpServer, type McpToolContext } from '../src/commands/mcp.js';

const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { [SKILLS_EXTENSION_ID]: {} } },
  'io.modelcontextprotocol/clientInfo': { name: 'mcp-skills-test', version: '0.0.0' },
};

const toolContext: McpToolContext = {
  apiUrl: 'http://localhost:3001',
  projectId: 'project-1',
  headers: { 'X-API-Key': 'key_test', 'Content-Type': 'application/json' },
};
const skillsUrl = `${toolContext.apiUrl}/api/projects/${toolContext.projectId}/skills`;

const SKILL_MD =
  '---\nname: dev-cli\ndescription: cli/ 코드를 수정할 때.\n---\n\n# dev-cli\n\nSee references/flow.md.\n';
const FLOW_MD = '# Flow\n\n1. build\n2. test\n';
const sha256 = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf-8')).digest('hex');
const fileMeta = (relativePath: string, content: string) => ({
  relativePath,
  kind: 'TEXT',
  mimeType: 'text/markdown',
  sizeBytes: Buffer.byteLength(content, 'utf-8'),
  sha256: sha256(content),
});

const devCli = {
  id: 'skill-1',
  slug: 'dev-cli',
  description: 'cli/ 코드를 수정할 때.',
  scope: 'PROJECT',
  archivedAt: null,
  files: [
    fileMeta('SKILL.md', SKILL_MD),
    fileMeta('references/flow.md', FLOW_MD),
    { relativePath: 'assets/logo.png', kind: 'BINARY', mimeType: 'image/png', sizeBytes: 10, sha256: 'ab'.repeat(32) },
  ],
};
const personal = { ...devCli, id: 'skill-2', slug: 'my-notes', scope: 'PERSONAL' };
const archived = { ...devCli, id: 'skill-3', slug: 'old-skill', archivedAt: '2026-11-01T00:00:00.000Z' };
const downloadResponse = {
  data: {
    ...devCli,
    files: [
      { relativePath: 'SKILL.md', content: SKILL_MD, sizeBytes: 0, sha256: sha256(SKILL_MD) },
      { relativePath: 'references/flow.md', content: FLOW_MD, sizeBytes: 0, sha256: sha256(FLOW_MD) },
    ],
  },
};

interface JsonRpcResponse {
  id: number;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

function connect(toolProfile: ToolProfile = 'full') {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createMcpServer(toolContext, '9.9.9', toolProfile), { transport: serverTransport });
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  let nextId = 1;
  clientTransport.onmessage = (message: any) => {
    const resolve = typeof message?.id === 'number' ? pending.get(message.id) : undefined;
    if (resolve) {
      pending.delete(message.id);
      resolve(message as JsonRpcResponse);
    }
  };
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      void clientTransport.send({ jsonrpc: '2.0', id, method, params: { ...params, _meta: MODERN_META } } as any);
    });
  return { request, handle };
}

/** A PROJECT skill record plus its download payload, built from file contents. */
function skillFixture(id: string, slug: string, description: string, files: Record<string, string>) {
  return {
    record: {
      id,
      slug,
      description,
      scope: 'PROJECT',
      archivedAt: null,
      files: Object.entries(files).map(([path, content]) => fileMeta(path, content)),
    },
    download: {
      data: {
        id,
        slug,
        files: Object.entries(files).map(([relativePath, content]) => ({
          relativePath,
          content,
          sizeBytes: Buffer.byteLength(content, 'utf-8'),
          sha256: sha256(content),
        })),
      },
    },
  };
}

const ODD_PATH_SKILL_MD = '---\nname: odd-paths\ndescription: 파일명 인코딩.\n---\n';
const oddPaths = skillFixture('skill-4', 'odd-paths', '파일명 인코딩.', {
  'SKILL.md': ODD_PATH_SKILL_MD,
  'references/설계 가이드.md': '# 설계\n',
  'references/Q#A?.md': '# Q&A\n',
  'references/100%.md': '# percent\n',
});
const doubleHyphen = skillFixture('skill-5', 'a--b', 'API는 허용, 스펙은 거부.', { 'SKILL.md': '# a--b\n' });
const longDescription = '가'.repeat(1100);
const longDesc = skillFixture('skill-6', 'long-desc', longDescription, { 'SKILL.md': '# long\n' });

const downloads: Record<string, unknown> = {
  'skill-1': downloadResponse,
  'skill-4': oddPaths.download,
  'skill-5': doubleHyphen.download,
  'skill-6': longDesc.download,
};

/** Serves the list API page by page (`params.page`) and downloads by id; anything else fails the test. */
function mockSkillApi(pages: unknown[][] = [[devCli, personal, archived]]) {
  return jest.spyOn(axios, 'get').mockImplementation(async (url: string, config?: { params?: { page?: number } }) => {
    if (url === skillsUrl) {
      const page = Number(config?.params?.page ?? 1);
      const data = pages[page - 1] ?? [];
      return { data: { data, meta: { total: data.length, page, pageSize: 100, totalPages: pages.length } } } as never;
    }
    const id = url.startsWith(`${skillsUrl}/`) ? url.slice(skillsUrl.length + 1).replace(/\/download$/, '') : '';
    if (downloads[id]) return { data: downloads[id] } as never;
    throw new Error(`unexpected GET ${url}`);
  });
}

const downloadCalls = (getSpy: ReturnType<typeof mockSkillApi>) =>
  getSpy.mock.calls.map(([url]) => url).filter((url) => url.endsWith('/download'));

describe('mcp project skills (Skills extension PoC)', () => {
  let openHandle: StdioServerHandle | undefined;

  afterEach(async () => {
    await openHandle?.close();
    openHandle = undefined;
    jest.restoreAllMocks();
  });

  it('advertises the skills extension only on profiles that expose skill reads', async () => {
    for (const [profile, expected] of [
      ['full', true],
      ['read', true],
      ['documents', false],
      ['minimal', false],
    ] as const) {
      const { request, handle } = connect(profile);
      const discover = await request('server/discover');
      await handle.close();

      expect(discover.error).toBeUndefined();
      expect(Boolean(discover.result?.capabilities?.extensions?.[SKILLS_EXTENSION_ID])).toBe(expected);
    }
  });

  it('lists PROJECT text skills from metadata alone, without downloading bodies', async () => {
    const getSpy = mockSkillApi();
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const list = await request('skills/list');

    expect(list.error).toBeUndefined();
    expect(list.result?.skills).toEqual([
      {
        uri: 'skill://dev-cli/SKILL.md',
        frontmatter: { name: 'dev-cli', description: 'cli/ 코드를 수정할 때.' },
        resources: [
          {
            uri: 'skill://dev-cli/SKILL.md',
            digest: `sha256:${sha256(SKILL_MD)}`,
            size: Buffer.byteLength(SKILL_MD, 'utf-8'),
          },
          {
            uri: 'skill://dev-cli/references/flow.md',
            digest: `sha256:${sha256(FLOW_MD)}`,
            size: Buffer.byteLength(FLOW_MD, 'utf-8'),
          },
        ],
      },
    ]);
    expect(list.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
    const urls = getSpy.mock.calls.map(([url]) => url);
    expect(urls).toEqual([skillsUrl]);
    expect(getSpy.mock.calls[0][1]).toMatchObject({ params: { scope: 'PROJECT', page: 1, pageSize: 100 } });
  });

  it('serves skills/get and file reads whose bytes match the listed digests', async () => {
    mockSkillApi();
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const list = await request('skills/list');
    const get = await request('skills/get', { uri: 'skill://dev-cli/SKILL.md' });

    expect(get.error).toBeUndefined();
    expect(get.result?.skill).toEqual(list.result?.skills[0]);

    for (const resource of list.result?.skills[0].resources ?? []) {
      const read = await request('resources/read', { uri: resource.uri });
      expect(read.error).toBeUndefined();
      const text = read.result?.contents?.[0]?.text as string;
      expect(`sha256:${sha256(text)}`).toBe(resource.digest);
    }
  });

  it('lists the same entries twice (deterministic digests)', async () => {
    mockSkillApi();
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const first = await request('skills/list');
    const second = await request('skills/list');

    expect(second.result?.skills).toEqual(first.result?.skills);
  });

  it('pages with a page-number cursor', async () => {
    const getSpy = mockSkillApi([[devCli], [oddPaths.record]]);
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const first = await request('skills/list');
    const second = await request('skills/list', { cursor: first.result?.nextCursor });

    expect(first.result?.nextCursor).toBe('2');
    expect(first.result?.skills.map((skill: { frontmatter: { name: string } }) => skill.frontmatter.name)).toEqual([
      'dev-cli',
    ]);
    expect(second.result?.nextCursor).toBeUndefined();
    expect(second.result?.skills.map((skill: { frontmatter: { name: string } }) => skill.frontmatter.name)).toEqual([
      'odd-paths',
    ]);
    expect(getSpy.mock.calls[1][1]).toMatchObject({ params: { scope: 'PROJECT', page: 2, pageSize: 100 } });
  });

  it('rejects a malformed cursor instead of restarting at page 1', async () => {
    const getSpy = mockSkillApi();
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    for (const cursor of ['abc', '0', '1.5', '-1']) {
      const list = await request('skills/list', { cursor });
      expect(list.error?.code).toBe(-32602);
    }
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('serves no PERSONAL or archived skill by direct URI, and never downloads one', async () => {
    const getSpy = mockSkillApi();
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    for (const slug of ['my-notes', 'old-skill']) {
      const get = await request('skills/get', { uri: `skill://${slug}/SKILL.md` });
      const read = await request('resources/read', { uri: `skill://${slug}/SKILL.md` });
      expect(get.error?.code).toBe(-32602);
      expect(read.error).toBeDefined();
    }
    expect(downloadCalls(getSpy)).toEqual([]);
  });

  it('reads a file with no skills/list first, and reports an unknown skill as not found', async () => {
    mockSkillApi();
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const read = await request('resources/read', { uri: 'skill://dev-cli/references/flow.md' });
    const unknown = await request('skills/get', { uri: 'skill://no-such-skill/SKILL.md' });

    expect(read.result?.contents?.[0]?.text).toBe(FLOW_MD);
    expect(unknown.error?.code).toBe(-32602);
  });

  it('reads files whose names hold spaces, non-ASCII, #, ? or %', async () => {
    mockSkillApi([[oddPaths.record]]);
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const list = await request('skills/list');
    const resources = list.result?.skills[0]?.resources ?? [];

    expect(resources).toHaveLength(4);
    for (const resource of resources) {
      expect(new URL(resource.uri).href).toBe(resource.uri);
      expect(resource.uri).not.toMatch(/[#?]/);
      const read = await request('resources/read', { uri: resource.uri });
      expect(read.error).toBeUndefined();
      expect(`sha256:${sha256(read.result?.contents?.[0]?.text)}`).toBe(resource.digest);
    }
    // A client that writes the path unencoded reaches the same file.
    const raw = await request('resources/read', { uri: 'skill://odd-paths/references/설계 가이드.md' });
    expect(raw.result?.contents?.[0]?.text).toBe('# 설계\n');
  });

  it('leaves out a slug the spec forbids and shortens a long description', async () => {
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockSkillApi([[devCli, doubleHyphen.record, longDesc.record]]);
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const list = await request('skills/list');
    const get = await request('skills/get', { uri: 'skill://a--b/SKILL.md' });

    const names = list.result?.skills.map((skill: { frontmatter: { name: string } }) => skill.frontmatter.name);
    expect(names).toEqual(['dev-cli', 'long-desc']);
    const description = list.result?.skills[1].frontmatter.description as string;
    expect(Array.from(description)).toHaveLength(1024);
    expect(description.endsWith('…')).toBe(true);
    expect(get.error?.code).toBe(-32602);
    expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain('not serving "a--b"');
  });

  describe('local synced copies', () => {
    const LEGACY = '2025-11-25';
    const MODERN = '2026-07-28';
    type Era = typeof LEGACY | typeof MODERN;
    let projectRoot: string;

    /**
     * `dev-cli`: synced, with the `.claude/` mirror. `odd-paths`: synced, but
     * only to mirrors Claude Code does not read. `long-desc`: not synced.
     */
    beforeEach(() => {
      projectRoot = mkdtempSync(join(tmpdir(), 'mcp-skills-local-'));
      mkdirSync(join(projectRoot, '.claude', 'skills', 'dev-cli'), { recursive: true });
      writeFileSync(join(projectRoot, '.claude', 'skills', 'dev-cli', 'SKILL.md'), SKILL_MD);
    });

    afterEach(() => {
      rmSync(projectRoot, { recursive: true, force: true });
    });

    function writeManifest(slugs: string[]) {
      mkdirSync(join(projectRoot, '.agentteams'), { recursive: true });
      const entries = slugs.map((slug) => ({
        skillId: `id-${slug}`,
        slug,
        version: '1',
        mirrorPaths: [`.agents/skills/${slug}/SKILL.md`],
      }));
      writeFileSync(
        join(projectRoot, '.agentteams', 'skills.manifest.json'),
        JSON.stringify({ version: 2, generatedAt: '2026-12-05T00:00:00.000Z', entries }),
      );
    }

    /** A connection in either era that names itself `clientName` (none when undefined). */
    async function connectAs(era: Era, clientName: string | undefined, context: McpToolContext) {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const handle = serveStdio(() => createMcpServer(context, '9.9.9'), { transport: serverTransport });
      const pending = new Map<number, (response: JsonRpcResponse) => void>();
      let nextId = 1;
      clientTransport.onmessage = (raw: unknown) => {
        const message = raw as JsonRpcResponse;
        const resolve = typeof message?.id === 'number' ? pending.get(message.id) : undefined;
        if (resolve) {
          pending.delete(message.id);
          resolve(message);
        }
      };
      const send = (method: string, params: Record<string, unknown>) =>
        new Promise<JsonRpcResponse>((resolve) => {
          const id = nextId++;
          pending.set(id, resolve);
          void clientTransport.send({ jsonrpc: '2.0', id, method, params } as never);
        });
      const capabilities = { extensions: { [SKILLS_EXTENSION_ID]: {} } };
      const clientInfo = clientName === undefined ? undefined : { name: clientName, version: '0.0.0' };
      if (era === LEGACY) {
        await send('initialize', { protocolVersion: LEGACY, capabilities, clientInfo: clientInfo ?? {} });
        await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
      }
      const meta = {
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientCapabilities': capabilities,
        ...(clientInfo ? { 'io.modelcontextprotocol/clientInfo': clientInfo } : {}),
      };
      const request = (method: string, params: Record<string, unknown> = {}) =>
        send(method, era === LEGACY ? params : { ...params, _meta: meta });
      return { request, handle };
    }

    const listedNames = async (request: (method: string) => Promise<JsonRpcResponse>) => {
      const list = await request('skills/list');
      expect(list.error).toBeUndefined();
      return list.result?.skills.map((skill: { frontmatter: { name: string } }) => skill.frontmatter.name);
    };

    const withRoot = () => ({ ...toolContext, projectRoot });

    it.each([MODERN, LEGACY] as Era[])(
      'leaves out for claude-code only the skills its .claude/skills copy holds (%s)',
      async (era) => {
        writeManifest(['dev-cli', 'odd-paths']);
        mockSkillApi([[devCli, oddPaths.record, longDesc.record]]);
        const { request, handle } = await connectAs(era, 'claude-code', withRoot());
        openHandle = handle;

        expect(await listedNames(request)).toEqual(['odd-paths', 'long-desc']);
      },
    );

    it.each([
      [MODERN, 'codex-mcp-client'],
      [LEGACY, 'codex-mcp-client'],
      [MODERN, undefined],
    ] as [Era, string | undefined][])(
      'leaves out every synced skill for a client whose path is not measured (%s, %s)',
      async (era, clientName) => {
        writeManifest(['dev-cli', 'odd-paths']);
        mockSkillApi([[devCli, oddPaths.record, longDesc.record]]);
        const { request, handle } = await connectAs(era, clientName, withRoot());
        openHandle = handle;

        expect(await listedNames(request)).toEqual(['long-desc']);
      },
    );

    it('lists everything when the session has no project root', async () => {
      writeManifest(['dev-cli', 'odd-paths']);
      mockSkillApi([[devCli, oddPaths.record, longDesc.record]]);
      const { request, handle } = await connectAs(MODERN, 'codex-mcp-client', toolContext);
      openHandle = handle;

      expect(await listedNames(request)).toEqual(['dev-cli', 'odd-paths', 'long-desc']);
    });

    it('lists everything for an unmeasured client when nothing was synced', async () => {
      mockSkillApi([[devCli, oddPaths.record, longDesc.record]]);
      const { request, handle } = await connectAs(MODERN, 'codex-mcp-client', withRoot());
      openHandle = handle;

      expect(await listedNames(request)).toEqual(['dev-cli', 'odd-paths', 'long-desc']);
    });

    it('still serves a left-out skill by skills/get and file reads, and says why it was left out', async () => {
      const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      writeManifest(['dev-cli']);
      mockSkillApi();
      const { request, handle } = await connectAs(MODERN, 'claude-code', withRoot());
      openHandle = handle;

      expect(await listedNames(request)).toEqual([]);
      const get = await request('skills/get', { uri: 'skill://dev-cli/SKILL.md' });
      const read = await request('resources/read', { uri: 'skill://dev-cli/references/flow.md' });

      expect(get.error).toBeUndefined();
      expect(get.result?.skill?.frontmatter?.name).toBe('dev-cli');
      expect(read.result?.contents?.[0]?.text).toBe(FLOW_MD);
      expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain(
        'not listing 1 (client-local-copy): dev-cli',
      );
    });

    it('treats a malformed manifest entry as not synced instead of failing the list', async () => {
      mkdirSync(join(projectRoot, '.agentteams'), { recursive: true });
      writeFileSync(
        join(projectRoot, '.agentteams', 'skills.manifest.json'),
        JSON.stringify({
          version: 2,
          generatedAt: '2026-12-05T00:00:00.000Z',
          entries: [null, { slug: 'dev-cli' }, {}],
        }),
      );
      mockSkillApi([[devCli, oddPaths.record]]);
      const { request, handle } = await connectAs(MODERN, 'codex-mcp-client', withRoot());
      openHandle = handle;

      expect(await listedNames(request)).toEqual(['odd-paths']);
    });

    it('checks the slug before probing for a local copy', async () => {
      const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      mkdirSync(join(projectRoot, '.claude', 'skills', 'a--b'), { recursive: true });
      writeFileSync(join(projectRoot, '.claude', 'skills', 'a--b', 'SKILL.md'), '# a--b\n');
      mockSkillApi([[doubleHyphen.record, longDesc.record]]);
      const { request, handle } = await connectAs(MODERN, 'claude-code', withRoot());
      openHandle = handle;

      expect(await listedNames(request)).toEqual(['long-desc']);
      const diagnostics = stderr.mock.calls.map(([line]) => String(line)).join('');
      expect(diagnostics).toContain('not serving "a--b"');
      expect(diagnostics).not.toContain('not listing');
    });
  });

  it('turns an API failure into a request error and keeps the connection', async () => {
    const failure = Object.assign(new Error('Request failed with status code 500'), {
      isAxiosError: true,
      response: { status: 500, data: { message: 'boom' } },
    });
    jest.spyOn(axios, 'get').mockRejectedValue(failure as never);
    const { request, handle } = connect();
    openHandle = handle;

    await request('server/discover');
    const list = await request('skills/list');
    const tools = await request('tools/list');

    expect(list.error).toBeDefined();
    expect(tools.error).toBeUndefined();
    expect(tools.result?.tools.length).toBeGreaterThan(0);
  });
});
