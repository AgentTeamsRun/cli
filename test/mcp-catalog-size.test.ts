import { describe, expect, it } from '@jest/globals';
import { getContextToolSpecs, measureToolDefinitionBudget, TOOL_PROFILES } from '@agentteams/context-tools';
import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/server';
import { connect, discover, MODERN_META, TEST_TOOL_CONTEXT } from './helpers/mcp.js';
import { getProfileToolSpecs, getUnionFreeToolProfiles } from '../src/mcp/catalog.js';

const definitionOf = (spec: { name: string; title?: string; description: string; inputSchema: z.ZodType }) => ({
  name: spec.name,
  title: spec.title,
  description: spec.description,
  inputSchema: z.toJSONSchema(spec.inputSchema),
});

const measureProfile = (profile: (typeof TOOL_PROFILES)[number]) => {
  const { readTools, localTools, writeTools } = getProfileToolSpecs(profile);
  const specs = [...readTools, ...localTools, ...writeTools];
  return {
    profile,
    ...measureToolDefinitionBudget(specs.map(definitionOf)),
  };
};

describe('mcp catalog size after stage 4 write tools', () => {
  it('keeps full in the union-free profile set so Kiro is not locked again', () => {
    const unionFree = getUnionFreeToolProfiles();
    expect(unionFree).toContain('full');
    expect(unionFree).toEqual([...TOOL_PROFILES]);
  });

  it('records per-profile tool counts and serialized catalog size', () => {
    const measurements = TOOL_PROFILES.map(measureProfile);
    process.stderr.write(`[mcp stage-4 catalog] ${JSON.stringify(measurements)}\n`);

    const byProfile = Object.fromEntries(measurements.map((item) => [item.profile, item]));

    // Stage 3 was 14 write tools (39 total in full). Stage 4 adds 3 write tools (42 total in full).
    // The plan-document link/unlink pair adds 2 more, full-only (44 total in full).
    expect(byProfile.full?.toolCount).toBe(44);
    expect(byProfile.read?.toolCount).toBe(getContextToolSpecs().length);
    expect(byProfile.documents?.toolCount).toBe(7);
    expect(byProfile.comments?.toolCount).toBe(12);
    expect(byProfile.minimal?.toolCount).toBe(3);

    expect(byProfile.full?.totalChars).toBeGreaterThan(60_000);
    // 쓰기 응답 요약 투영 설명과 코멘트 생성 부모별 반환 계약 명시로 70.5k가 됐다(2026-10-04).
    // guide-first를 세션당 한 번+해시 재사용 문구로 바꾸면서도 설명을 줄여 증가 없이 유지했다(2026-10-05).
    expect(byProfile.full?.totalChars).toBeLessThan(71_000);
    expect(byProfile.minimal?.totalChars).toBeLessThan(4_000);
  });
});

const readOnlyTools = [...getContextToolSpecs().map(({ name }) => name), 'agentteams_guide_get', 'agentteams_resolve'];
const additiveWrites = [
  'agentteams_document_create',
  'agentteams_plan_document_link',
  'agentteams_comment_create',
  'agentteams_comment_reply_create',
  'agentteams_postmortem_create',
];
const deletes = [
  'agentteams_document_delete',
  'agentteams_comment_delete',
  'agentteams_comment_reply_delete',
  'agentteams_coaction_delete',
];
const otherDestructiveWrites = [
  'agentteams_document_update',
  'agentteams_plan_document_unlink',
  'agentteams_comment_update',
  'agentteams_comment_reply_update',
  'agentteams_coaction_create',
  'agentteams_coaction_update',
  'agentteams_postmortem_update',
  'agentteams_codereview_create',
  'agentteams_codereview_update',
  'agentteams_codereview_finding_status_set',
];

it.each(TOOL_PROFILES)('advertises tool effects and measures annotation size in %s', async (profile) => {
  const { client, handle } = connect(TEST_TOOL_CONTEXT, profile);
  try {
    await discover(client);
    const response = await client.request('tools/list', { _meta: MODERN_META });
    expect(response.error).toBeUndefined();
    const tools: Tool[] = response.result?.tools;
    if (profile === 'full') {
      const expectedNames = [...readOnlyTools, ...additiveWrites, ...deletes, ...otherDestructiveWrites];
      expect(tools.map(({ name }) => name).sort()).toEqual(expectedNames.sort());
    }
    for (const tool of tools) {
      expect(tool.annotations).toEqual({
        readOnlyHint: readOnlyTools.includes(tool.name),
        destructiveHint: deletes.includes(tool.name) || otherDestructiveWrites.includes(tool.name),
      });
      if (deletes.includes(tool.name)) {
        expect(tool.description).toContain('Confirm with the user before deleting');
        expect(tool.description).toContain('Without expectedUpdatedAt this is an unconditional delete');
      }
    }
    const totalChars = JSON.stringify(tools).length;
    const withoutHints = tools.map(({ annotations: _annotations, ...definition }) => definition);
    const addedChars = totalChars - JSON.stringify(withoutHints).length;
    expect(addedChars).toBeGreaterThan(0);
    process.stderr.write(`[mcp tools/list] ${JSON.stringify({ profile, totalChars, addedChars })}\n`);
  } finally {
    await handle.close();
  }
});
