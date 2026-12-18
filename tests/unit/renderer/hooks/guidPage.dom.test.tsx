import { galleryFixture } from '../../contentCatalog/galleryFixture';
vi.mock('@/renderer/components/ContentCatalog/useContentCatalog', () => ({
  useContentCatalog: () => ({ current: galleryFixture, accept: () => {}, act: async () => {} }),
}));
/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LayoutContext } from '@/renderer/hooks/context/LayoutContext';
import { COMFY_FAMILIES } from '@/renderer/pages/guid/Creation/comfyDraft';
import type { ModelCenterEntry } from '@/renderer/pages/guid/Creation/modelCenterEntry';
import type { ChatFileRef } from '@/common/types/chatFile';

const {
  refreshCatalog,
  modelSelectionMock,
  agentSelectionMock,
  locationMock,
  guidInputMock,
  capturedGuidActionRowProps,
  capturedAssistantSelectionAreaProps,
  capturedGuidInputCardProps,
  capturedGuidSendDeps,
  resolveGuidAssistantDefaultsMock,
  sendMock,
  navigateMock,
} = vi.hoisted(() => ({
  refreshCatalog: vi.fn(),
  modelSelectionMock: {
    modelList: [],
    isGoogleAuth: false,
    current_model: undefined,
    setCurrentModel: vi.fn(),
    resetCurrentModel: vi.fn(),
  },
  agentSelectionMock: {
    selectedAssistantId: 'bare-aionrs',
    selectedAssistant: {
      id: 'bare-aionrs',
      source: 'generated',
      name: 'Aion CLI',
      name_i18n: {},
      description_i18n: {},
      enabled: true,
      sort_order: 10,
      preset_agent_type: 'aionrs',
      enabled_skills: [],
      custom_skill_names: [],
      disabled_builtin_skills: [],
      context_i18n: {},
      prompts: [],
      prompts_i18n: {},
      models: [],
      agent_status: 'online',
      team_selectable: true,
      deletable: false,
    },
    assistants: [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ],
    selectedAssistantBackend: 'aionrs',
    selectedAssistantAvailable: true,
    selectedMode: 'default',
    setSelectedMode: vi.fn(),
    selectedAcpModel: null,
    setSelectedAcpModel: vi.fn(),
    currentAcpCachedModelInfo: null,
    defaultAssistantId: 'bare-aionrs',
    setSelectedAssistantId: vi.fn(),
  },
  guidInputMock: {
    input: '',
    setInput: vi.fn(),
    files: [] as ChatFileRef[],
    setFiles: vi.fn(),
    dir: '',
    setDir: vi.fn(),
    loading: false,
    setLoading: vi.fn(),
    isInputFocused: false,
    isFileDragging: false,
    dragHandlers: {},
    onPaste: vi.fn(),
    handleTextareaFocus: vi.fn(),
    handleTextareaBlur: vi.fn(),
    handleFilesUploaded: vi.fn(),
    handleRemoveFile: vi.fn(),
  },
  locationMock: {
    state: null as unknown,
    key: 'guid-location',
    pathname: '/guid',
    search: '',
    hash: '',
  },
  capturedGuidActionRowProps: [] as Array<Record<string, unknown>>,
  capturedAssistantSelectionAreaProps: [] as Array<Record<string, unknown>>,
  capturedGuidInputCardProps: [] as Array<Record<string, unknown>>,
  capturedGuidSendDeps: [] as Array<Record<string, unknown>>,
  resolveGuidAssistantDefaultsMock: vi.fn(() => ({
    disabledBuiltinSkillIds: [],
    skillIds: [],
    mcpIds: [],
  })),
  sendMock: {
    handleSend: vi.fn(),
    sendMessageHandler: vi.fn(),
    isButtonDisabled: false,
  },
  navigateMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; [key: string]: unknown }) => options?.defaultValue || key,
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateMock,
  useLocation: () => locationMock,
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      listAvailableSkills: { invoke: vi.fn().mockResolvedValue([]) },
    },
  },
}));

vi.mock('@/renderer/hooks/mcp/catalog', () => ({
  ensureBackendMcpCatalog: vi.fn().mockResolvedValue({ allServers: [] }),
}));

vi.mock('@/renderer/hooks/chat/useInputFocusRing', () => ({
  useInputFocusRing: () => ({
    activeBorderColor: '#000',
    inactiveBorderColor: '#ccc',
    activeShadow: 'none',
  }),
}));

vi.mock('@/renderer/pages/guid/hooks/useGuidModelSelection', () => ({
  useGuidModelSelection: () => modelSelectionMock,
}));
vi.mock('@/renderer/components/settings/SettingsModal/CloudAccount/Provider', () => ({
  useOptionalCloudAccount: () => ({ refreshCatalog }),
}));

const useGuidAssistantSelectionMock = vi.fn(() => agentSelectionMock);

vi.mock('@/renderer/pages/guid/hooks/useGuidAssistantSelection', () => ({
  useGuidAssistantSelection: (...args: unknown[]) => useGuidAssistantSelectionMock(...args),
  resolveAssistantSelectionKey: vi.fn(),
  pickDefaultAssistantSelectionKey: vi.fn(),
}));

vi.mock('@/renderer/pages/guid/hooks/useGuidInput', () => ({
  useGuidInput: () => guidInputMock,
}));

vi.mock('@/renderer/pages/guid/hooks/useGuidSend', () => ({
  useGuidSend: (deps: Record<string, unknown>) => {
    capturedGuidSendDeps.push(deps);
    return sendMock;
  },
}));

vi.mock('@/renderer/pages/guid/hooks/useTypewriterPlaceholder', () => ({
  useTypewriterPlaceholder: () => '',
}));

vi.mock('@/renderer/pages/guid/components/AssistantSelectionArea', () => ({
  default: (props: Record<string, unknown>) => {
    capturedAssistantSelectionAreaProps.push(props);
    return <div data-testid='assistant-selection-area' />;
  },
}));

vi.mock('@/renderer/pages/guid/components/GuidActionRow', () => ({
  default: (props: Record<string, unknown>) => {
    capturedGuidActionRowProps.push(props);
    return <div data-testid='guid-action-row' />;
  },
}));

vi.mock('@/renderer/pages/guid/components/GuidInputCard', () => ({
  default: (props: Record<string, unknown>) => {
    capturedGuidInputCardProps.push(props);
    return <div data-testid='guid-input-card'>{props.actionRow as React.ReactNode}</div>;
  },
}));

vi.mock('@/renderer/pages/guid/components/GuidModelSelector', () => ({
  default: () => <div data-testid='guid-model-selector' />,
}));

vi.mock('@/renderer/pages/guid/components/QuickActionButtons', () => ({
  default: () => <div data-testid='guid-quick-actions' />,
}));

vi.mock('@/renderer/components/settings/SettingsModal/contents/FeedbackReportModal', () => ({
  default: () => null,
}));

vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({
  default: () => null,
}));

vi.mock('@/renderer/hooks/system/useLiveTranscriptInsertion', () => ({
  useLiveTranscriptInsertion: () => ({ handleLiveTranscript: vi.fn() }),
}));

vi.mock('@/renderer/hooks/system/useSpeechInput', () => ({
  appendSpeechTranscript: (prev: string, next: string) => `${prev}${next}`,
}));

vi.mock('@/renderer/utils/platform', () => ({
  isElectronDesktop: () => true,
  openExternalUrl: vi.fn(),
  resolveExtensionAssetUrl: vi.fn(),
  resolveBackendAssetUrl: vi.fn((path: string) => path),
}));

vi.mock('@/renderer/pages/guid/utils/assistantDefaults', () => ({
  resolveGuidAssistantDefaults: (...args: unknown[]) => resolveGuidAssistantDefaultsMock(...args),
}));

const swrMock = vi.hoisted(() => ({
  useSWRMock: vi.fn(),
}));

const assistantDetailFixture = {
  prompts: {
    recommended: [],
    recommended_i18n: {
      'en-US': [
        'Create a three-page financial dashboard with profit, revenue mix, and conditional formatting highlights',
      ],
    },
  },
  defaults: {
    model: { mode: 'auto' },
    permission: { mode: 'auto' },
    skills: { mode: 'auto', value: [] },
    mcps: { mode: 'auto', value: [] },
  },
  preferences: {
    last_model_id: null,
    last_permission_value: null,
    last_skill_ids: [],
    last_disabled_builtin_skill_ids: [],
    last_mcp_ids: [],
  },
};

vi.mock('swr', async () => {
  const actual = await vi.importActual<typeof import('swr')>('swr');
  return {
    ...actual,
    default: swrMock.useSWRMock,
    mutate: vi.fn(),
  };
});

import GuidPage from '@/renderer/pages/guid/GuidPage';

const guidInputCardProps = {
  input: 'Existing Guid draft\nCreate with /cron in AionUi',
  onInputChange: vi.fn(),
  onKeyDown: vi.fn(),
  onPaste: vi.fn(),
  onFocus: vi.fn(),
  onBlur: vi.fn(),
  placeholder: 'Message',
  isInputActive: false,
  isFileDragging: false,
  activeBorderColor: 'var(--color-primary-6)',
  inactiveBorderColor: 'var(--color-border-2)',
  activeShadow: 'none',
  dragHandlers: {},
  files: [],
  onRemoveFile: vi.fn(),
  actionRow: null,
  workspaceDir: '',
  onSelectWorkspace: vi.fn(),
  onClearWorkspace: vi.fn(),
};

describe('GuidPage', () => {
  beforeEach(() => {
    localStorage.removeItem('openh3.creative-prompt-round');
    vi.stubGlobal('__APP_VERSION__', '2.2.2');
    locationMock.state = null;
    locationMock.key = 'guid-location';
    locationMock.pathname = '/guid';
    guidInputMock.input = '';
    guidInputMock.files = [];
    modelSelectionMock.current_model = undefined;
    navigateMock.mockReset();
    swrMock.useSWRMock.mockReturnValue({ data: null });
    capturedGuidActionRowProps.length = 0;
    capturedAssistantSelectionAreaProps.length = 0;
    capturedGuidInputCardProps.length = 0;
    capturedGuidSendDeps.length = 0;
    useGuidAssistantSelectionMock.mockClear();
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });
    modelSelectionMock.modelList = [];
    modelSelectionMock.setCurrentModel.mockReset();
    modelSelectionMock.resetCurrentModel.mockReset();
    agentSelectionMock.currentAgentModeOptions = [];
    agentSelectionMock.currentAcpCachedModelInfo = null;
    agentSelectionMock.selectedAssistantBackend = 'aionrs';
    agentSelectionMock.setSelectedAcpModel.mockReset();
    agentSelectionMock.setSelectedMode.mockReset();
    agentSelectionMock.assistants = [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ];
  });

  it('shows the OCR hint only for ordinary Core chats with a managed text-only model and a picture', async () => {
    refreshCatalog.mockClear();
    const model = {
      id: 'managed',
      name: 'Cloud',
      use_model: 'opaque',
      managed_by: 'cloud_account',
      model_settings: { opaque: { image_input: 'unsupported' } },
    };
    modelSelectionMock.current_model = model;
    guidInputMock.files = [{ kind: 'project', pe_id: 'p', relative_path: 'notes/example.jpeg' }];
    const view = render(<GuidPage />);
    const hint = 'conversation.chat.managedTextOnlyImages';
    expect(await screen.findByText(hint)).toBeVisible();
    expect(refreshCatalog).toHaveBeenCalledExactlyOnceWith(false);
    guidInputMock.files = [{ kind: 'local', path: 'notes/example.jpg.txt' }];
    view.rerender(<GuidPage />);
    expect(screen.queryByText(hint)).toBeNull();
    guidInputMock.files = [{ kind: 'local', path: 'notes/example.jpg' }];
    modelSelectionMock.current_model = { ...model, managed_by: undefined };
    view.rerender(<GuidPage />);
    expect(screen.queryByText(hint)).toBeNull();
    modelSelectionMock.current_model = model;
    agentSelectionMock.selectedAssistantBackend = 'claude';
    view.rerender(<GuidPage />);
    expect(screen.queryByText(hint)).toBeNull();
    agentSelectionMock.selectedAssistantBackend = 'aionrs';
    locationMock.pathname = '/ai-creation';
    view.rerender(<GuidPage />);
    expect(screen.queryByText(hint)).toBeNull();
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing replace contract for ordinary Guid prefills', () => {
    locationMock.state = { prefillPrompt: 'Replace with this prompt' };
    guidInputMock.setInput.mockClear();
    guidInputMock.setFiles.mockClear();
    guidInputMock.setDir.mockClear();

    render(<GuidPage />);

    expect(guidInputMock.setInput).toHaveBeenCalledWith('Replace with this prompt');
    expect(guidInputMock.setFiles).toHaveBeenCalledWith([]);
    expect(guidInputMock.setDir).toHaveBeenCalledWith('');
    expect(capturedGuidInputCardProps.at(-1)?.focusRequestKey).toBeUndefined();
  });

  it('keeps replacing attachments supplied by an ordinary Guid prefill', () => {
    locationMock.state = {
      prefillPrompt: 'Replace prompt and attachments',
      prefillFiles: ['/tmp/one.png', '/tmp/two.png'],
    };
    guidInputMock.setFiles.mockClear();

    render(<GuidPage />);

    // Prefill attachments carry no source tag → seeded as `upload` refs.
    expect(guidInputMock.setFiles).toHaveBeenCalledWith([
      { kind: 'upload', path: '/tmp/one.png' },
      { kind: 'upload', path: '/tmp/two.png' },
    ]);
  });

  it('appends a draft-preserving prefill without clearing attachments or workspace', () => {
    locationMock.state = {
      prefillPrompt: 'Create with /cron in AionUi',
      preservePrefillDraft: true,
      focusPrefill: true,
      returnTo: 'conversation-sidebar',
    };
    guidInputMock.setInput.mockClear();
    guidInputMock.setFiles.mockClear();
    guidInputMock.setDir.mockClear();

    const { rerender, unmount } = render(<GuidPage />);

    const inputUpdater = guidInputMock.setInput.mock.calls[0]?.[0];
    expect(inputUpdater).toBeTypeOf('function');
    expect(inputUpdater('Existing Guid draft')).toBe('Existing Guid draft\nCreate with /cron in AionUi');
    expect(guidInputMock.setFiles).not.toHaveBeenCalled();
    expect(guidInputMock.setDir).not.toHaveBeenCalled();
    expect(capturedGuidInputCardProps.at(-1)?.focusRequestKey).toBe('guid-location');
    expect(navigateMock).toHaveBeenCalledWith('/guid', {
      replace: true,
      state: { returnTo: 'conversation-sidebar' },
    });

    locationMock.state = { returnTo: 'conversation-sidebar' };
    locationMock.key = 'guid-location-replaced';
    rerender(<GuidPage />);
    expect(guidInputMock.setInput).toHaveBeenCalledOnce();
    expect(guidInputMock.setDir).not.toHaveBeenCalled();

    unmount();
    guidInputMock.setInput.mockClear();
    render(<GuidPage />);
    expect(guidInputMock.setInput).not.toHaveBeenCalled();
  });

  it('removes a consumed preserved prefill even when no other navigation state remains', () => {
    locationMock.state = {
      prefillPrompt: 'Create with /cron in AionUi',
      preservePrefillDraft: true,
      focusPrefill: true,
    };

    render(<GuidPage />);

    expect(navigateMock).toHaveBeenCalledWith('/guid', { replace: true, state: null });
  });

  it('keeps a generic conversation heading and omits assistant-detail chrome on the home page', () => {
    render(<GuidPage />);

    expect(screen.queryByLabelText('common.back')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Assistant Details')).not.toBeInTheDocument();
    expect(screen.getByText('conversation.welcome.title')).toBeInTheDocument();
    expect(screen.getByTestId('assistant-selection-area')).toBeInTheDocument();
    const latestAssistantSelectionAreaProps = capturedAssistantSelectionAreaProps.at(-1);
    const latestGuidActionRowProps = capturedGuidActionRowProps.at(-1);
    const latestGuidInputCardProps = capturedGuidInputCardProps.at(-1);

    expect(capturedAssistantSelectionAreaProps.length).toBeGreaterThan(0);
    expect(latestAssistantSelectionAreaProps).not.toHaveProperty('is_presetAgent');
    expect(latestAssistantSelectionAreaProps).not.toHaveProperty('selectedAgentInfo');
    expect(latestAssistantSelectionAreaProps).toHaveProperty('creationContext', false);
    expect(capturedGuidActionRowProps.length).toBeGreaterThan(0);
    expect(latestGuidActionRowProps).not.toHaveProperty('hidePresetTag');
    expect(latestGuidActionRowProps).not.toHaveProperty('is_presetAgent');
    expect(latestGuidActionRowProps).not.toHaveProperty('selectedAgent');
    expect(latestGuidActionRowProps).not.toHaveProperty('selectedAgentInfo');
    expect(latestGuidActionRowProps).not.toHaveProperty('onClosePresetTag');
    expect(capturedGuidInputCardProps.length).toBeGreaterThan(0);
    expect(latestGuidInputCardProps).not.toHaveProperty('mentionOpen');
    expect(latestGuidInputCardProps).not.toHaveProperty('mentionSelectorBadge');
    expect(latestGuidInputCardProps).not.toHaveProperty('mentionDropdown');
  });

  it('keeps the new conversation draft when clicking New Chat again', () => {
    locationMock.state = { resetAssistant: true };
    guidInputMock.input = 'Draft that is still being written';
    guidInputMock.setInput.mockClear();

    const { rerender } = render(<GuidPage />);

    locationMock.state = null;
    locationMock.key = 'guid-location-replaced';
    rerender(<GuidPage />);

    locationMock.state = { resetAssistant: true };
    locationMock.key = 'guid-location-new-chat-again';
    rerender(<GuidPage />);

    expect(guidInputMock.setInput).not.toHaveBeenCalledWith('');
    expect(capturedGuidInputCardProps.at(-1)?.input).toBe('Draft that is still being written');
  });

  it('shows creation templates and fills the composer when using one', () => {
    locationMock.pathname = '/ai-creation';
    guidInputMock.setInput.mockClear();

    render(<GuidPage />);

    expect(screen.getByText('guid.aiCreation')).toBeInTheDocument();
    expect(capturedAssistantSelectionAreaProps.at(-1)).toHaveProperty('creationContext', true);
    expect(screen.getAllByRole('article')).toHaveLength(52);
    fireEvent.click(
      within(
        screen.getByRole('article', {
          name: galleryFixture.entries.find((e) => e.id === 'official:poster')!.title['zh-CN'],
        })
      ).getByRole('button', {
        name: 'guid.templateUse',
      })
    );
    expect(guidInputMock.setInput).toHaveBeenCalledWith(
      (
        galleryFixture.entries.find(
          (e) => e.id === 'official:poster'
        ) as import('@/common/contentCatalog/schema').OfficialTemplate
      ).prompt['zh-CN']
    );
  });

  it.each(COMFY_FAMILIES.filter(({ family }) => !['h3', 'flux-3-image-klein'].includes(family)))(
    'drafts only the short Skill instruction for $name without sending',
    ({ family, name }) => {
      locationMock.pathname = '/ai-creation';
      guidInputMock.setInput.mockClear();
      sendMock.sendMessageHandler.mockClear();
      render(<GuidPage />);
      const card = screen.getByRole('region', { name });
      fireEvent.click(within(card).getByRole('button', { name: 'guid.comfy.actions.install' }));
      expect(guidInputMock.setInput).toHaveBeenCalledExactlyOnceWith('guid.comfy.prompts.install');
      expect(capturedGuidSendDeps.at(-1)?.creationIntent).toEqual({
        family,
        intent: 'install',
        profileId: undefined,
        requestId: expect.any(String),
      });
      expect(capturedGuidInputCardProps.at(-1)?.focusRequestKey).toBeTruthy();
      const controls = capturedGuidActionRowProps.at(-1)?.creationControls as React.ReactElement;
      const target = render(controls);
      expect(target.getByTestId('creation-install-target').textContent).toContain(name);
      expect(target.queryByTestId('creation-model-selector')).toBeNull();
      expect(sendMock.sendMessageHandler).not.toHaveBeenCalled();
    }
  );

  it('prepares the H3 card through its pinned model-center handoff before any send', async () => {
    locationMock.pathname = '/ai-creation';
    guidInputMock.setInput.mockClear();
    sendMock.sendMessageHandler.mockClear();
    const { rerender } = render(<GuidPage />);
    const card = screen.getByRole('region', { name: 'H3' });
    fireEvent.click(within(card).getByRole('button', { name: 'guid.comfy.actions.install' }));
    expect(navigateMock).toHaveBeenCalledExactlyOnceWith('/ai-creation', {
      replace: true,
      state: {
        modelCenterEntry: {
          token: expect.any(String),
          action: 'install',
          intent: { family: 'h3', intent: 'install', profileId: undefined, requestId: expect.any(String) },
        },
      },
    });
    expect(guidInputMock.setInput).not.toHaveBeenCalled();
    expect(sendMock.sendMessageHandler).not.toHaveBeenCalled();

    const navigation = navigateMock.mock.calls[0][1] as { state: { modelCenterEntry: ModelCenterEntry } };
    locationMock.state = navigation.state;
    locationMock.key = 'h3-model-center-entry';
    rerender(<GuidPage />);
    await waitFor(() =>
      expect(capturedGuidSendDeps.at(-1)?.creationIntent).toMatchObject({
        family: 'h3',
        intent: 'install',
        requestId:
          navigation.state.modelCenterEntry.action === 'install'
            ? navigation.state.modelCenterEntry.intent.requestId
            : undefined,
        pinnedInstallInput: 'guid.comfy.prompts.install',
      })
    );
    expect(guidInputMock.setInput).toHaveBeenCalledExactlyOnceWith('guid.comfy.prompts.install');
    const controls = capturedGuidActionRowProps.at(-1)?.creationControls as React.ReactElement;
    const target = render(controls);
    expect(target.getByTestId('creation-install-target').textContent).toContain('H3');
    expect(target.queryByTestId('creation-model-selector')).toBeNull();
    expect(sendMock.sendMessageHandler).not.toHaveBeenCalled();
  });

  it('does not offer a fresh gated FLUX installation from the creation gallery', () => {
    locationMock.pathname = '/ai-creation';
    guidInputMock.setInput.mockClear();
    sendMock.sendMessageHandler.mockClear();
    render(<GuidPage />);

    expect(screen.queryByRole('region', { name: 'FLUX 3 Image Klein' })).not.toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(guidInputMock.setInput).not.toHaveBeenCalled();
    expect(sendMock.sendMessageHandler).not.toHaveBeenCalled();
  });

  it('adds model installation requests to the editable composer without sending or changing the selected H3 target', () => {
    locationMock.pathname = '/ai-creation';
    guidInputMock.setInput.mockClear();
    sendMock.sendMessageHandler.mockClear();
    const { unmount } = render(<GuidPage />);
    const card = screen.getByRole('region', { name: 'Qwen-Edit' });
    fireEvent.click(card.querySelector('button')!);
    expect(guidInputMock.setInput).toHaveBeenCalledWith('guid.comfy.prompts.install');
    expect(sendMock.sendMessageHandler).not.toHaveBeenCalled();
    expect(capturedGuidSendDeps.at(-1)?.creationIntent).toEqual({
      family: 'qwen-edit',
      intent: 'install',
      profileId: undefined,
      requestId: expect.any(String),
    });
    expect(capturedGuidInputCardProps.at(-1)?.focusRequestKey).toBeTruthy();
    expect(screen.getAllByRole('article')).toHaveLength(52);
    unmount();
    guidInputMock.input = 'guid.comfy.prompts.install';
    render(<GuidPage />);
    expect(capturedGuidSendDeps.at(-1)?.creationIntent).toMatchObject({ family: 'qwen-edit', intent: 'install' });
  });

  it('lets verified versions be selected and keeps downloaded versions available for repair', () => {
    locationMock.pathname = '/ai-creation';
    swrMock.useSWRMock.mockImplementation((key: string | null) => ({
      data:
        key === 'creation.comfy-inventory'
          ? {
              complete: true,
              diagnostics: [],
              profiles: [
                {
                  id: 'qwen-fp8',
                  family: 'qwen-edit',
                  kind: 'image',
                  name: 'Qwen-Edit FP8',
                  version: '2509',
                  quantization: 'fp8',
                  state: 'verified',
                  capabilities: ['image-edit'],
                },
                {
                  id: 'z-bf16',
                  family: 'z-image',
                  kind: 'image',
                  name: 'Z-Image BF16',
                  version: 'v1',
                  quantization: 'bf16',
                  state: 'downloaded',
                  capabilities: ['text-to-image'],
                },
              ],
            }
          : null,
    }));
    render(<GuidPage />);
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Qwen-Edit' })).getByRole('button', {
        name: /guid.comfy.(use|selected)/,
      })
    );
    expect(capturedGuidSendDeps.at(-1)?.creationModel).toMatchObject({ profileId: 'qwen-fp8', kind: 'image' });
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Z-Image' })).getByRole('button', {
        name: 'guid.comfy.workflows.details',
      })
    );
    const repair = within(screen.getByRole('dialog'))
      .getAllByRole('button', { name: 'guid.comfy.actions.repair' })
      .at(-1)!;
    fireEvent.click(repair);
    expect(capturedGuidSendDeps.at(-1)?.creationIntent).toMatchObject({
      family: 'z-image',
      profileId: 'z-bf16',
      intent: 'repair',
    });
  });

  it('ignores legacy selectedAgentKey navigation state when preselecting an assistant', () => {
    locationMock.state = {
      selectedAgentKey: 'bare:claude',
    };

    render(<GuidPage />);

    expect(useGuidAssistantSelectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        preselectAssistantId: undefined,
      })
    );
  });

  it('renders example prompts with wrapping text for long assistant suggestions', () => {
    agentSelectionMock.assistants = [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {
          'en-US': [
            'Create a three-page financial dashboard with profit, revenue mix, and conditional formatting highlights',
          ],
        },
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ];

    swrMock.useSWRMock.mockImplementation((key: string | null) => {
      if (key?.startsWith('guid.assistant.detail.')) {
        return {
          data: assistantDetailFixture,
        };
      }
      return { data: null };
    });

    render(<GuidPage />);

    const promptButton = screen.getByRole('button', {
      name: /Create a three-page financial dashboard with profit/i,
    });

    expect(promptButton.className).toContain('!whitespace-normal');
    expect(promptButton.className).toContain('!break-words');
  });

  it('falls back to default instruction prompts when the selected assistant has no recommendations', () => {
    render(<GuidPage />);

    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.image' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.reference' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.story' })).toBeInTheDocument();
    const setup = screen.getByRole('button', { name: 'guid.defaultPrompts.models' });
    fireEvent.click(setup);
    expect(guidInputMock.setInput).toHaveBeenCalledWith('guid.defaultPrompts.models');
  });

  it('rotates creative suggestions on demand and on a new conversation without changing the draft', () => {
    const { rerender } = render(<GuidPage />);
    guidInputMock.setInput.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'guid.refreshPrompts' }));
    expect(screen.queryByRole('button', { name: 'guid.defaultPrompts.image' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.product' })).toBeInTheDocument();
    guidInputMock.input = 'my unfinished request';
    rerender(<GuidPage />);
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.product' })).toBeInTheDocument();
    expect(guidInputMock.setInput).not.toHaveBeenCalled();
    locationMock.key = 'another-conversation';
    locationMock.state = { resetAssistant: true };
    rerender(<GuidPage />);
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.poster' })).toBeInTheDocument();
    locationMock.key = 'consumed-reset-state';
    locationMock.state = null;
    rerender(<GuidPage />);
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.poster' })).toBeInTheDocument();
  });

  it('does not seed skill defaults from the assistant list while detail is loading', async () => {
    agentSelectionMock.assistants = [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: ['stale-list-skill'],
        custom_skill_names: [],
        disabled_builtin_skills: ['stale-disabled-builtin'],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ];
    swrMock.useSWRMock.mockReturnValue({ data: null });

    render(<GuidPage />);

    await vi.waitFor(() => {
      const latestDeps = capturedGuidSendDeps.at(-1);
      expect(latestDeps).toMatchObject({
        guidEnabledSkills: undefined,
        guidDisabledBuiltinSkills: undefined,
      });
    });
  });

  it('waits for assistant defaults before automatically sending a model-center installation', async () => {
    locationMock.pathname = '/ai-creation';
    locationMock.state = {
      modelCenterEntry: {
        token: 'install-click',
        action: 'install',
        intent: { family: 'z-image', intent: 'install', requestId: 'center-install' },
      },
    };
    guidInputMock.input = 'guid.comfy.prompts.install';
    swrMock.useSWRMock.mockImplementation((key: unknown) => ({
      data: typeof key === 'string' && key.startsWith('guid.assistant.detail.') ? assistantDetailFixture : undefined,
    }));
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      modelId: 'gpt-4.1',
      permissionMode: 'yolo',
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });
    modelSelectionMock.modelList = [
      { id: 'test-provider', name: 'Test', models: ['gpt-4.1'], use_model: 'gpt-4.1', enabled: true },
    ];
    modelSelectionMock.current_model = modelSelectionMock.modelList[0];
    let finish!: () => void;
    modelSelectionMock.setCurrentModel.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    sendMock.sendMessageHandler.mockClear();
    const view = render(<GuidPage />);
    await waitFor(() => expect(modelSelectionMock.setCurrentModel).toHaveBeenCalled());
    expect(sendMock.sendMessageHandler).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(sendMock.sendMessageHandler).toHaveBeenCalledTimes(1));
    expect(agentSelectionMock.setSelectedMode).toHaveBeenCalledWith('yolo', { persistPreference: false });
    view.unmount();
    modelSelectionMock.current_model = undefined;
  });

  it('retains a manual permission choice when a provider refreshes after loading defaults', async () => {
    swrMock.useSWRMock.mockImplementation((key: unknown) => ({
      data: typeof key === 'string' && key.startsWith('guid.assistant.detail.') ? assistantDetailFixture : undefined,
    }));
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      modelId: undefined,
      permissionMode: 'yolo',
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });
    const view = render(<GuidPage />);
    await waitFor(() =>
      expect(agentSelectionMock.setSelectedMode).toHaveBeenCalledWith('yolo', { persistPreference: false })
    );
    const select = capturedGuidActionRowProps.at(-1)?.onModeSelect as (mode: string) => void;
    select('default');
    agentSelectionMock.setSelectedMode.mockClear();
    modelSelectionMock.modelList = [
      { id: 'fresh', name: 'Fresh', models: ['fresh'], use_model: 'fresh', enabled: true },
    ];
    await act(async () => view.rerender(<GuidPage />));
    expect(agentSelectionMock.setSelectedMode).not.toHaveBeenCalled();
    view.unmount();
    modelSelectionMock.modelList = [];
  });

  it('applies an aionrs assistant default model after provider models load', async () => {
    swrMock.useSWRMock.mockImplementation((key: unknown) => ({
      data: key === null ? undefined : assistantDetailFixture,
    }));
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      modelId: 'gpt-4.1',
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });

    const { rerender } = render(<GuidPage />);

    expect(modelSelectionMock.setCurrentModel).not.toHaveBeenCalled();

    modelSelectionMock.modelList = [
      {
        id: 'provider-openai',
        name: 'OpenAI',
        models: ['gpt-4.1'],
        use_model: 'gpt-4o',
        enabled: true,
      },
    ];

    rerender(<GuidPage />);

    await vi.waitFor(() => {
      expect(modelSelectionMock.setCurrentModel).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'provider-openai',
          use_model: 'gpt-4.1',
        }),
        { persistPreference: false, automatic: true, fixed: false }
      );
    });
  });

  it('does not reapply assistant default model over a guid-page model selection', async () => {
    swrMock.useSWRMock.mockImplementation((key: unknown) => ({
      data: key === null ? undefined : assistantDetailFixture,
    }));
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      modelId: 'default',
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });
    agentSelectionMock.selectedAssistantBackend = 'claude';
    agentSelectionMock.currentAcpCachedModelInfo = {
      current_model_id: 'default',
      current_model_label: 'Default',
      available_models: [
        { id: 'default', label: 'Default' },
        { id: 'global.anthropic.claude-opus-4-8', label: 'Opus 4.8' },
      ],
    };

    const { rerender } = render(<GuidPage />);

    await vi.waitFor(() => {
      expect(agentSelectionMock.setSelectedAcpModel).toHaveBeenCalledWith('default', { persistPreference: false });
    });
    agentSelectionMock.setSelectedAcpModel.mockClear();

    const latestActionRowProps = capturedGuidActionRowProps.at(-1);
    const modelSelectorNode = latestActionRowProps?.modelSelectorNode as React.ReactElement<{
      setSelectedAcpModel: (model: string) => void;
    }>;
    const setSelectedAcpModel = modelSelectorNode.props.setSelectedAcpModel;
    setSelectedAcpModel('global.anthropic.claude-opus-4-8');

    expect(agentSelectionMock.setSelectedAcpModel).toHaveBeenCalledWith('global.anthropic.claude-opus-4-8', {
      persistPreference: false,
    });
    agentSelectionMock.setSelectedAcpModel.mockClear();

    agentSelectionMock.currentAcpCachedModelInfo = {
      current_model_id: 'default',
      current_model_label: 'Default',
      available_models: [
        { id: 'default', label: 'Default' },
        { id: 'global.anthropic.claude-opus-4-8', label: 'Opus 4.8' },
        { id: 'global.anthropic.claude-sonnet-4-8', label: 'Sonnet 4.8' },
      ],
    };
    rerender(<GuidPage />);

    expect(agentSelectionMock.setSelectedAcpModel).not.toHaveBeenCalledWith('default', {
      persistPreference: false,
    });
  });

  it('sends on Enter with empty input (empty-input start), matching the button', () => {
    guidInputMock.input = '';
    sendMock.isButtonDisabled = false;
    sendMock.sendMessageHandler.mockClear();

    render(<GuidPage />);

    const onKeyDown = capturedGuidInputCardProps.at(-1)?.onKeyDown as (event: unknown) => void;
    const preventDefault = vi.fn();
    onKeyDown({ key: 'Enter', shiftKey: false, preventDefault });

    expect(preventDefault).toHaveBeenCalled();
    expect(sendMock.sendMessageHandler).toHaveBeenCalledTimes(1);
  });

  it('does not send on Enter while the send gate is disabled', () => {
    guidInputMock.input = '';
    sendMock.isButtonDisabled = true;
    sendMock.sendMessageHandler.mockClear();

    render(<GuidPage />);

    const onKeyDown = capturedGuidInputCardProps.at(-1)?.onKeyDown as (event: unknown) => void;
    onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: vi.fn() });

    expect(sendMock.sendMessageHandler).not.toHaveBeenCalled();

    // Restore shared mock state for later tests.
    sendMock.isButtonDisabled = false;
  });
});

describe('GuidInputCard prefill focus', () => {
  it('focuses a draft-preserving prefill on desktop', async () => {
    const { default: GuidInputCard } = await vi.importActual<
      typeof import('@/renderer/pages/guid/components/GuidInputCard')
    >('@/renderer/pages/guid/components/GuidInputCard');

    const originalDraft = 'Existing Guid draft';
    const { rerender } = render(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} input={originalDraft} focusRequestKey='desktop-prefill' />
      </LayoutContext.Provider>
    );

    const textarea = screen.getByTestId('guid-input');
    await waitFor(() => expect(textarea).toHaveFocus());
    expect((textarea as HTMLTextAreaElement).selectionStart).toBe(originalDraft.length);

    const outsideTarget = document.createElement('button');
    document.body.append(outsideTarget);
    outsideTarget.focus();
    rerender(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} focusRequestKey='desktop-prefill' />
      </LayoutContext.Provider>
    );
    await waitFor(() => expect(textarea).toHaveFocus());
    expect((textarea as HTMLTextAreaElement).selectionStart).toBe(guidInputCardProps.input.length);

    outsideTarget.focus();
    rerender(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} focusRequestKey='desktop-prefill' />
      </LayoutContext.Provider>
    );
    expect(outsideTarget).toHaveFocus();

    rerender(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} input={`${guidInputCardProps.input}!`} />
      </LayoutContext.Provider>
    );
    expect(outsideTarget).toHaveFocus();
    outsideTarget.remove();
  });

  it('does not force focus for a mobile prefill', async () => {
    const { default: GuidInputCard } = await vi.importActual<
      typeof import('@/renderer/pages/guid/components/GuidInputCard')
    >('@/renderer/pages/guid/components/GuidInputCard');

    render(
      <LayoutContext.Provider value={{ isMobile: true, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} focusRequestKey='mobile-prefill' />
      </LayoutContext.Provider>
    );

    expect(screen.getByTestId('guid-input')).not.toHaveFocus();
  });

  it('does not focus without an explicit request key', async () => {
    const { default: GuidInputCard } = await vi.importActual<
      typeof import('@/renderer/pages/guid/components/GuidInputCard')
    >('@/renderer/pages/guid/components/GuidInputCard');
    const outsideTarget = document.createElement('button');
    document.body.append(outsideTarget);
    outsideTarget.focus();

    render(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} />
      </LayoutContext.Provider>
    );

    expect(outsideTarget).toHaveFocus();
    outsideTarget.remove();
  });
});
