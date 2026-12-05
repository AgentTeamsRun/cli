import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import axios from 'axios';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { createMcpServer, type McpToolContext } from '../src/commands/mcp.js';
import {
  advertisesFormElicitation,
  classifyDeleteConfirmation,
  decideDeleteConfirmation,
} from '../src/mcp/deleteConfirmation.js';
import { RUNNER_TYPE_ENV } from '../src/utils/agentIdentity.js';

const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const FORM_ELICITATION = { elicitation: { form: {} } };
/** The one client the gate is verified for (`DELETE_CONFIRMATION_CLIENTS`). */
const CLAUDE_CODE = 'claude-code';
/** Codex: advertises form elicitation, declines in `codex exec`, drops the runner variable. */
const CODEX = 'codex-mcp-client';

const toolContext: McpToolContext = {
  apiUrl: 'http://localhost:3001',
  projectId: 'project-1',
  headers: { 'X-API-Key': 'key_test', 'Content-Type': 'application/json' },
};
const base = `${toolContext.apiUrl}/api/projects/${toolContext.projectId}`;

/** The four gated tools, their arguments and the DELETE each one sends. */
const DELETE_TOOLS = [
  { name: 'agentteams_document_delete', args: { id: 'doc-1' }, url: `${base}/documents/doc-1` },
  { name: 'agentteams_comment_delete', args: { commentId: 'comment-1' }, url: `${base}/comments/comment-1` },
  { name: 'agentteams_comment_reply_delete', args: { replyId: 'reply-1' }, url: `${base}/comment-replies/reply-1` },
  { name: 'agentteams_coaction_delete', args: { id: 'act-1' }, url: `${base}/co-actions/act-1` },
] as const;
const DOCUMENT_DELETE = DELETE_TOOLS[0];

type Era = typeof MODERN | typeof LEGACY;
type ElicitAnswer = { action: string; content?: Record<string, unknown> };
type ElicitationParams = {
  message: string;
  requestedSchema: { properties: Record<string, { type: string }> };
};

interface JsonRpcResponse {
  id: number;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

interface ConnectOptions {
  /** `clientInfo.name` sent at `initialize` (legacy) or in every envelope (modern). */
  clientName?: string;
  /** Extra `_meta` on legacy `tools/call`, for a client that also sends 2026 envelope keys. */
  legacyCallMeta?: Record<string, unknown>;
}

/**
 * A client for one era. It answers a server-sent `elicitation/create` (legacy
 * shim) with `answer`, and replays a modern `input_required` result once with
 * the same answer as `inputResponses`, so both eras run one full confirmation.
 */
async function connect(
  era: Era,
  capabilities: Record<string, unknown>,
  answer?: ElicitAnswer,
  { clientName = CLAUDE_CODE, legacyCallMeta }: ConnectOptions = {},
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createMcpServer(toolContext, '9.9.9'), { transport: serverTransport });
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  const elicitations: ElicitationParams[] = [];
  let nextId = 1;
  clientTransport.onmessage = (raw: unknown) => {
    const message = raw as { id?: unknown; method?: string; params?: ElicitationParams };
    if (message?.method === 'elicitation/create') {
      if (message.params) elicitations.push(message.params);
      void clientTransport.send({ jsonrpc: '2.0', id: message.id, result: answer ?? { action: 'cancel' } } as never);
      return;
    }
    const id = typeof message.id === 'number' ? message.id : undefined;
    const resolve = id === undefined ? undefined : pending.get(id);
    if (resolve && id !== undefined) {
      pending.delete(id);
      resolve(message as JsonRpcResponse);
    }
  };
  const send = (method: string, params: Record<string, unknown>) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      void clientTransport.send({ jsonrpc: '2.0', id, method, params } as never);
    });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientCapabilities': capabilities,
    'io.modelcontextprotocol/clientInfo': { name: clientName, version: '0.0.0' },
  };

  if (era === LEGACY) {
    await send('initialize', {
      protocolVersion: LEGACY,
      capabilities,
      clientInfo: { name: clientName, version: '0.0.0' },
    });
    await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
  }

  async function callTool(name: string, args: Record<string, unknown>) {
    if (era === LEGACY) {
      return send('tools/call', { name, arguments: args, ...(legacyCallMeta ? { _meta: legacyCallMeta } : {}) });
    }
    const first = await send('tools/call', { name, arguments: args, _meta: meta });
    if (first.result?.resultType !== 'input_required' || !answer) return first;
    elicitations.push(first.result.inputRequests.confirm.params);
    return send('tools/call', {
      name,
      arguments: args,
      _meta: meta,
      inputResponses: { confirm: answer },
      ...(first.result.requestState ? { requestState: first.result.requestState } : {}),
    });
  }

  return { callTool, elicitations, handle };
}

const textOf = (response: JsonRpcResponse) => response.result?.content?.[0]?.text as string;

describe('delete confirmation gate (pure rules)', () => {
  it('turns on only for a verified client with form elicitation outside a runner session', () => {
    const decide = (overrides: Partial<Parameters<typeof decideDeleteConfirmation>[0]>) =>
      decideDeleteConfirmation({
        elicitationFormAdvertised: true,
        isRunnerSession: false,
        clientName: CLAUDE_CODE,
        ...overrides,
      });
    expect(decide({})).toEqual({ confirm: true });
    expect(decide({ isRunnerSession: true })).toEqual({ confirm: false, reason: 'runner-session' });
    expect(decide({ elicitationFormAdvertised: false })).toEqual({ confirm: false, reason: 'no-form-elicitation' });
    expect(decide({ clientName: CODEX })).toEqual({ confirm: false, reason: 'unverified-client' });
    expect(decide({ clientName: undefined })).toEqual({ confirm: false, reason: 'unverified-client' });
  });

  it('reads form elicitation like the SDK: empty object means form, url alone does not', () => {
    expect(advertisesFormElicitation({ elicitation: { form: {} } })).toBe(true);
    expect(advertisesFormElicitation({ elicitation: { form: {}, url: {} } })).toBe(true);
    expect(advertisesFormElicitation({ elicitation: {} })).toBe(true);
    expect(advertisesFormElicitation({ elicitation: { url: {} } })).toBe(false);
    expect(advertisesFormElicitation({})).toBe(false);
    expect(advertisesFormElicitation(undefined)).toBe(false);
  });

  it('accepts only accept with a boolean true', () => {
    const accept = (content?: Record<string, unknown>) => ({ kind: 'elicit', action: 'accept', content });
    expect(classifyDeleteConfirmation(accept({ confirm: true }))).toBe('accepted');
    expect(classifyDeleteConfirmation(accept({ confirm: false }))).toBe('unconfirmed');
    expect(classifyDeleteConfirmation(accept({ confirm: 'true' }))).toBe('invalid');
    expect(classifyDeleteConfirmation(accept())).toBe('invalid');
    expect(classifyDeleteConfirmation({ kind: 'elicit', action: 'decline' })).toBe('declined');
    expect(classifyDeleteConfirmation({ kind: 'elicit', action: 'cancel' })).toBe('cancelled');
    expect(classifyDeleteConfirmation({ kind: 'sampling' })).toBe('invalid');
  });
});

describe('delete confirmation gate over stdio', () => {
  let openHandle: StdioServerHandle | undefined;
  let savedRunnerType: string | undefined;

  beforeEach(() => {
    // A runner-launched test run must not switch the gate off for every case.
    savedRunnerType = process.env[RUNNER_TYPE_ENV];
    delete process.env[RUNNER_TYPE_ENV];
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    await openHandle?.close();
    openHandle = undefined;
    if (savedRunnerType === undefined) delete process.env[RUNNER_TYPE_ENV];
    else process.env[RUNNER_TYPE_ENV] = savedRunnerType;
    jest.restoreAllMocks();
  });

  describe.each([MODERN, LEGACY] as const)('era %s, form elicitation advertised', (era) => {
    it.each(DELETE_TOOLS)('$name deletes after accept with confirm: true', async ({ name, args, url }) => {
      const deleteSpy = jest.spyOn(axios, 'delete').mockResolvedValue({ data: null } as never);
      const { callTool, elicitations, handle } = await connect(era, FORM_ELICITATION, {
        action: 'accept',
        content: { confirm: true },
      });
      openHandle = handle;

      const response = await callTool(name, args);

      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeFalsy();
      expect(deleteSpy.mock.calls.map(([called]) => called)).toEqual([url]);
      expect(elicitations).toHaveLength(1);
      const target = Object.values(args)[0];
      expect(elicitations[0].message).toContain(target);
      expect(elicitations[0].message).toContain(name);
      expect(elicitations[0].requestedSchema.properties.confirm.type).toBe('boolean');
    });

    it.each<[string, ElicitAnswer, string]>([
      ['decline', { action: 'decline' }, 'declined'],
      ['cancel', { action: 'cancel' }, 'cancelled'],
      ['accept with confirm: false', { action: 'accept', content: { confirm: false } }, 'without the delete box'],
      ['accept with confirm: "true"', { action: 'accept', content: { confirm: 'true' } }, 'not an acceptance'],
    ])('sends no delete on %s', async (_label, answer, reason) => {
      const deleteSpy = jest.spyOn(axios, 'delete').mockResolvedValue({ data: null } as never);
      const { callTool, handle } = await connect(era, FORM_ELICITATION, answer);
      openHandle = handle;

      const response = await callTool(DOCUMENT_DELETE.name, DOCUMENT_DELETE.args);

      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBe(true);
      expect(textOf(response)).toContain('Not deleted');
      expect(textOf(response)).toContain(reason);
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it('does not gate a destructive update tool', async () => {
      const putSpy = jest
        .spyOn(axios, 'put')
        .mockResolvedValue({ data: { data: { id: 'doc-1', updatedAt: '2026-12-01T00:00:00.000Z' } } } as never);
      const { callTool, elicitations, handle } = await connect(era, FORM_ELICITATION, { action: 'decline' });
      openHandle = handle;

      const response = await callTool('agentteams_document_update', { id: 'doc-1', title: '새 제목' });

      expect(response.result?.isError).toBeFalsy();
      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(elicitations).toEqual([]);
    });
  });

  describe.each([MODERN, LEGACY] as const)('era %s, gate off', (era) => {
    it('deletes without asking for a client whose runner sessions are unverified (Codex)', async () => {
      const deleteSpy = jest.spyOn(axios, 'delete').mockResolvedValue({ data: null } as never);
      const { callTool, elicitations, handle } = await connect(
        era,
        FORM_ELICITATION,
        { action: 'decline' },
        {
          clientName: CODEX,
        },
      );
      openHandle = handle;

      const response = await callTool(DOCUMENT_DELETE.name, DOCUMENT_DELETE.args);

      expect(response.result?.isError).toBeFalsy();
      expect(JSON.parse(textOf(response))).toEqual({ deleted: true, id: 'doc-1' });
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(elicitations).toEqual([]);
    });

    it.each([
      ['no elicitation advertised', {}],
      ['url elicitation only', { elicitation: { url: {} } }],
    ])('deletes without asking when %s', async (_label, capabilities) => {
      const deleteSpy = jest.spyOn(axios, 'delete').mockResolvedValue({ data: null } as never);
      const { callTool, elicitations, handle } = await connect(era, capabilities);
      openHandle = handle;

      const response = await callTool(DOCUMENT_DELETE.name, DOCUMENT_DELETE.args);

      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeFalsy();
      expect(JSON.parse(textOf(response))).toEqual({ deleted: true, id: 'doc-1' });
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(elicitations).toEqual([]);
    });

    it('deletes without asking in a runner session even with form elicitation', async () => {
      process.env[RUNNER_TYPE_ENV] = 'CLAUDE_CODE';
      const deleteSpy = jest.spyOn(axios, 'delete').mockResolvedValue({ data: null } as never);
      const { callTool, elicitations, handle } = await connect(era, FORM_ELICITATION, { action: 'cancel' });
      openHandle = handle;

      const response = await callTool(DOCUMENT_DELETE.name, DOCUMENT_DELETE.args);

      expect(response.result?.isError).toBeFalsy();
      expect(JSON.parse(textOf(response))).toEqual({ deleted: true, id: 'doc-1' });
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(elicitations).toEqual([]);
    });
  });

  describe('legacy era reads the initialize handshake, not stray _meta keys', () => {
    const envelopeClaim = (capabilities: Record<string, unknown>) => ({
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientCapabilities': capabilities,
      'io.modelcontextprotocol/clientInfo': { name: CLAUDE_CODE, version: '0.0.0' },
    });

    it('stays off when initialize declared no elicitation, whatever _meta claims', async () => {
      const deleteSpy = jest.spyOn(axios, 'delete').mockResolvedValue({ data: null } as never);
      const { callTool, elicitations, handle } = await connect(LEGACY, {}, undefined, {
        legacyCallMeta: envelopeClaim(FORM_ELICITATION),
      });
      openHandle = handle;

      const response = await callTool(DOCUMENT_DELETE.name, DOCUMENT_DELETE.args);

      expect(response.result?.isError).toBeFalsy();
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(elicitations).toEqual([]);
    });

    it('still asks when initialize declared form elicitation, whatever _meta claims', async () => {
      const deleteSpy = jest.spyOn(axios, 'delete').mockResolvedValue({ data: null } as never);
      const { callTool, elicitations, handle } = await connect(
        LEGACY,
        FORM_ELICITATION,
        { action: 'accept', content: { confirm: true } },
        { legacyCallMeta: envelopeClaim({}) },
      );
      openHandle = handle;

      const response = await callTool(DOCUMENT_DELETE.name, DOCUMENT_DELETE.args);

      expect(response.result?.isError).toBeFalsy();
      expect(elicitations).toHaveLength(1);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    });
  });
});
