/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolveGuidAssistantDefaults } from '@/renderer/pages/guid/utils/assistantDefaults';
import type { AssistantDetail } from '@/common/types/agent/assistantTypes';

const buildDetail = (
  overrides: Partial<AssistantDetail['defaults']> = {},
  preferences?: Partial<AssistantDetail['preferences']>
): AssistantDetail =>
  ({
    id: 'assistant-1',
    source: 'user',
    profile: {
      name: 'Writer',
      name_i18n: {},
      description: 'desc',
      description_i18n: {},
      avatar: '🤖',
    },
    state: {
      enabled: true,
      sort_order: 1,
    },
    engine: {
      agent_id: 'aionrs-test',
      agent: { type: 'aionrs', source: 'internal' },
    },
    rules: {
      content: '',
      storage_mode: 'user_file',
    },
    prompts: {
      recommended: [],
      recommended_i18n: {},
    },
    defaults: {
      model: { mode: 'auto' },
      permission: { mode: 'auto' },
      thought_level: { mode: 'auto' },
      skills: { mode: 'fixed', value: [] },
      mcps: { mode: 'auto', value: [] },
      ...overrides,
    },
    capabilities: {
      default_skill_ids: [],
      custom_skill_names: [],
      default_disabled_builtin_skill_ids: [],
    },
    preferences: {
      last_model_id: undefined,
      last_permission_value: undefined,
      last_thought_level_value: undefined,
      last_skill_ids: [],
      last_disabled_builtin_skill_ids: [],
      last_mcp_ids: [],
      ...preferences,
    },
  }) satisfies AssistantDetail;

describe('resolveGuidAssistantDefaults', () => {
  it('returns fixed defaults directly', () => {
    const resolved = resolveGuidAssistantDefaults(
      buildDetail({
        model: { mode: 'fixed', value: 'gemini-2.5-pro' },
        permission: { mode: 'fixed', value: 'yolo' },
        thought_level: { mode: 'fixed', value: 'medium' },
        mcps: { mode: 'fixed', value: ['mcp-a', 'mcp-b'] },
      })
    );

    expect(resolved).toEqual({
      modelId: 'gemini-2.5-pro',
      permissionMode: 'yolo',
      thoughtLevel: 'medium',
      skillIds: [],
      disabledBuiltinSkillIds: [],
      mcpIds: ['mcp-a', 'mcp-b'],
    });
  });

  it('falls back to remembered values for auto defaults', () => {
    const resolved = resolveGuidAssistantDefaults(
      buildDetail(
        {
          model: { mode: 'auto' },
          permission: { mode: 'auto' },
          skills: { mode: 'auto', value: [] },
          mcps: { mode: 'auto', value: [] },
        },
        {
          last_model_id: 'claude-sonnet-4',
          last_permission_value: 'plan',
          last_thought_level_value: 'high',
          last_skill_ids: ['skill-a'],
          last_disabled_builtin_skill_ids: ['skill-b'],
          last_mcp_ids: ['mcp-1'],
        }
      )
    );

    expect(resolved).toEqual({
      modelId: 'claude-sonnet-4',
      permissionMode: 'plan',
      thoughtLevel: 'high',
      skillIds: ['skill-a'],
      disabledBuiltinSkillIds: ['skill-b'],
      mcpIds: ['mcp-1'],
    });
  });

  it('uses fixed generated assistant skill defaults instead of remembered disabled builtins', () => {
    const detail = {
      ...buildDetail(
        {
          skills: { mode: 'fixed', value: [] },
        },
        {
          last_skill_ids: ['custom-skill'],
          last_disabled_builtin_skill_ids: ['todo-tracker'],
        }
      ),
      source: 'generated',
    } satisfies AssistantDetail;

    const resolved = resolveGuidAssistantDefaults(detail);

    expect(resolved).toEqual({
      modelId: undefined,
      permissionMode: 'yolo',
      thoughtLevel: undefined,
      skillIds: [],
      disabledBuiltinSkillIds: [],
      mcpIds: [],
    });
  });

  it('preserves explicit choices and only defaults the generated Core entry to full access', () => {
    const core = { ...buildDetail(), source: 'generated' } satisfies AssistantDetail;
    expect(resolveGuidAssistantDefaults(core).permissionMode).toBe('yolo');
    for (const mode of ['default', 'auto_edit', 'yolo']) {
      expect(
        resolveGuidAssistantDefaults({ ...core, preferences: { ...core.preferences, last_permission_value: mode } })
          .permissionMode
      ).toBe(mode);
      expect(
        resolveGuidAssistantDefaults({
          ...core,
          defaults: { ...core.defaults, permission: { mode: 'fixed', value: mode } },
        }).permissionMode
      ).toBe(mode);
    }
    const cli = {
      ...core,
      engine: { agent_id: 'other', agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' } },
    } satisfies AssistantDetail;
    expect(resolveGuidAssistantDefaults(cli).permissionMode).toBeUndefined();
  });

  it('uses the advertised built-in Codex full-access id only when no preference exists', () => {
    const codex = {
      ...buildDetail(),
      source: 'generated',
      engine: { agent_id: 'codex', agent: { type: 'acp', source: 'builtin', acp_backend: 'codex' } },
    } satisfies AssistantDetail;
    for (const id of ['agent-full-access', 'full-access']) {
      const modes = [{ value: 'auto' }, { value: id }];
      expect(resolveGuidAssistantDefaults(codex, [], modes).permissionMode).toBe(id);
      expect(
        resolveGuidAssistantDefaults(
          { ...codex, preferences: { ...codex.preferences, last_permission_value: 'auto' } },
          [],
          modes
        ).permissionMode
      ).toBe('auto');
    }
    expect(resolveGuidAssistantDefaults(codex, [], [{ value: 'auto' }]).permissionMode).toBeUndefined();
    expect(
      resolveGuidAssistantDefaults({ ...codex, source: 'user' }, [], [{ value: 'full-access' }]).permissionMode
    ).toBeUndefined();
  });

  it('returns empty values when auto defaults have no remembered values yet', () => {
    const resolved = resolveGuidAssistantDefaults(buildDetail());

    expect(resolved).toEqual({
      modelId: undefined,
      permissionMode: undefined,
      thoughtLevel: undefined,
      skillIds: [],
      disabledBuiltinSkillIds: [],
      mcpIds: [],
    });
  });

  it('returns fixed skill defaults from assistant detail instead of list payload fields', () => {
    const resolved = resolveGuidAssistantDefaults(
      buildDetail({
        skills: { mode: 'fixed', value: ['skill-fixed'] },
      })
    );

    expect(resolved).toEqual({
      modelId: undefined,
      permissionMode: undefined,
      thoughtLevel: undefined,
      skillIds: ['skill-fixed'],
      disabledBuiltinSkillIds: [],
      mcpIds: [],
    });
  });
});

it('selects the built-in video tools only for a fresh automatic Aion CLI configuration', () => {
  const server = {
    id: 'video',
    name: 'aionui-video-media',
    enabled: true,
    builtin: true,
  } as import('@/common/config/storage').IMcpServer;
  const detail = buildDetail({}, { last_mcp_ids: undefined });
  expect(resolveGuidAssistantDefaults(detail, [server]).mcpIds).toEqual(['video']);
  expect(resolveGuidAssistantDefaults(buildDetail({}, { last_mcp_ids: [] }), [server]).mcpIds).toEqual([]);
  expect(
    resolveGuidAssistantDefaults(buildDetail({ mcps: { mode: 'fixed', value: [] } }, { last_mcp_ids: undefined }), [
      server,
    ]).mcpIds
  ).toEqual([]);
  expect(resolveGuidAssistantDefaults(detail, [{ ...server, enabled: false }]).mcpIds).toEqual([]);
});
