import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Message } from '@arco-design/web-react';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import AionrsSendBox from '@/renderer/pages/conversation/platforms/aionrs/AionrsSendBox';
import type { AionrsModelSelection } from '@/renderer/pages/conversation/platforms/aionrs/useAionrsModelSelection';
import type { IProvider } from '@/common/config/storage';
import type { CreationRequest } from '@/common/chat/document/creation/creation';
import type { FileOrFolderItem } from '@/renderer/utils/file/fileTypes';
import type { TeamSendBoxRuntime } from '@/renderer/pages/team/components/teamSendRuntime';
import { resetGuidDraft, useGuidDraft } from '@/renderer/pages/guid/hooks/useGuidDraft';
import {
  beginComfySelectionChange,
  captureCreationRetrySnapshot,
} from '@/renderer/pages/conversation/runtime/Creation/useComfySelectionPending';
import { templateSnapshotFixture } from '../../contentCatalog/galleryFixture';
const bindComfy = vi.fn().mockResolvedValue({ ok: true });
const requestInstall = vi.fn();
const mobile = vi.hoisted(() => ({
  enabled: false,
  refreshCatalog: vi.fn(),
  files: [] as string[],
  workspaceItems: [] as (string | FileOrFolderItem)[],
  creationRequest: undefined as CreationRequest | undefined,
}));
vi.mock('@/renderer/components/settings/SettingsModal/CloudAccount/Provider', () => ({
  useOptionalCloudAccount: () => ({ refreshCatalog: mobile.refreshCatalog }),
}));
vi.mock('@/common/chat/document/creation/comfyApi', () => ({
  comfyApi: {
    bind: (...args: unknown[]) => bindComfy(...args),
    requestInstall: (...args: unknown[]) => requestInstall(...args),
  },
}));

const {
  ensureConversationRuntimeMock,
  sendMessageInvokeMock,
  translateMock,
  useTeamPermissionMock,
  setSendBoxHandlerMock,
  markSendFailedMock,
  markSendStartedMock,
  markSendAcceptedMock,
  sendBoxPropsSpy,
  addOrUpdateMessageMock,
  enqueueMock,
  clearFilesMock,
  draftMutateMock,
  draftContentRef,
  runtimeViewIsProcessingRef,
} = vi.hoisted(() => ({
  ensureConversationRuntimeMock: vi.fn().mockResolvedValue({ recovered: false, config_options: [], runtime: null }),
  sendMessageInvokeMock: vi.fn().mockResolvedValue(undefined),
  translateMock: (key: string, options?: { defaultValue?: string; reason?: string }) =>
    options?.reason ? `${key}: ${options.reason}` : (options?.defaultValue ?? key),
  useTeamPermissionMock: vi.fn(),
  setSendBoxHandlerMock: vi.fn(),
  markSendFailedMock: vi.fn(),
  markSendStartedMock: vi.fn(),
  markSendAcceptedMock: vi.fn(),
  sendBoxPropsSpy: vi.fn(),
  addOrUpdateMessageMock: vi.fn(),
  enqueueMock: vi.fn(),
  clearFilesMock: vi.fn(),
  draftMutateMock: vi.fn(),
  draftContentRef: { current: '' },
  runtimeViewIsProcessingRef: { current: false },
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      sendMessage: {
        invoke: sendMessageInvokeMock,
      },
      stop: {
        invoke: vi.fn().mockResolvedValue(undefined),
      },
    },
  },
}));

vi.mock('@/renderer/components/chat/SendBox', () => ({
  default: ({
    onSend,
    onChange,
    active,
    onFocused,
    disabled,
    sendDisabled,
    rightTools,
    sendButtonPrefix,
    topRightOverlay,
    onAddToDraft,
    addToDraftDisabled,
    selectedSessions,
    onSelectedSessionsChange,
    crossSessionEnabled,
    isTeamConversation,
    onMobilePlusClick,
  }: {
    onSend: (message: string) => Promise<void>;
    onChange?: (value: string) => void;
    active?: boolean;
    onFocused?: () => void;
    disabled?: boolean;
    sendDisabled?: boolean;
    rightTools?: React.ReactNode;
    sendButtonPrefix?: React.ReactNode;
    topRightOverlay?: React.ReactNode;
    onAddToDraft?: () => void;
    addToDraftDisabled?: boolean;
    selectedSessions?: Array<{ id: string }>;
    onSelectedSessionsChange?: (sessions: Array<{ id: string }>) => void;
    crossSessionEnabled?: boolean;
    isTeamConversation?: boolean;
    onMobilePlusClick?: () => void;
  }) => {
    sendBoxPropsSpy({
      active,
      onFocused,
      disabled,
      sendDisabled,
      onAddToDraft,
      addToDraftDisabled,
      selectedSessions,
      onSelectedSessionsChange,
      crossSessionEnabled,
      isTeamConversation,
    });
    return (
      <div>
        {onMobilePlusClick && (
          <button type='button' onClick={onMobilePlusClick}>
            mobile model sheet
          </button>
        )}
        {rightTools}
        {sendButtonPrefix}
        {topRightOverlay}
        <button type='button' onClick={() => onChange?.('hello')}>
          change
        </button>
        <button
          type='button'
          onClick={() => {
            // Models the Enter-key submit path: in the real component Enter
            // reaches `onSend` regardless of the button's visual `sendDisabled`
            // state — the parent decides whether to block+toast.
            void onSend('Hello').catch(() => {});
          }}
        >
          send
        </button>
      </div>
    );
  },
}));

vi.mock('@/renderer/components/agent/AgentModeSelector', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/CommandQueuePanel', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/MobileActionSheet', () => ({
  default: ({
    entries,
  }: {
    entries: Array<{ submenu?: { options: Array<{ key: string; description?: string }> } }>;
  }) => (
    <div>
      {entries
        .flatMap((entry) => entry.submenu?.options ?? [])
        .map((option) => (
          <span key={option.key}>{option.description}</span>
        ))}
    </div>
  ),
  useAttachEntry: () => ({ entries: [], hiddenFileInput: null }),
}));
vi.mock('@/renderer/components/chat/ThoughtDisplay', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/FileAttachButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/FilePreview', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/HorizontalFileList', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', () => ({
  classifyConfigSetError: () => 'unknown',
  useAcpConfigOptions: () => ({
    setStatus: { state: 'idle' },
    mode: null,
    model: null,
    thoughtLevel: null,
    reload: vi.fn(),
    setConfigOption: vi.fn(),
  }),
}));
vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({
    creationRequest: mobile.creationRequest,
    loadedSkills: [],
    loadedMcpStatuses: [],
  }),
}));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({
  useLayoutContext: () => ({ isMobile: mobile.enabled }),
}));
vi.mock('@/renderer/hooks/chat/useAutoTitle', () => ({
  useAutoTitle: () => ({
    checkAndUpdateTitle: vi.fn(),
  }),
}));
vi.mock('@/renderer/hooks/chat/useSendBoxDraft', () => ({
  getSendBoxDraftHook: () => () => ({
    data: {
      atPath: mobile.workspaceItems,
      uploadFile: mobile.files,
      content: draftContentRef.current,
    },
    mutate: draftMutateMock,
  }),
}));
vi.mock('@/renderer/hooks/chat/useSendBoxFiles', () => ({
  useSendBoxFiles: () => ({
    handleFilesAdded: vi.fn(),
    clearFiles: clearFilesMock,
  }),
  createSetUploadFile: () => vi.fn(),
}));
vi.mock('@/renderer/hooks/chat/useSlashCommands', () => ({
  useSlashCommands: () => [],
}));
vi.mock('@/renderer/hooks/file/useOpenFileSelector', () => ({
  useOpenFileSelector: () => ({
    openFileSelector: vi.fn(),
    onSlashBuiltinCommand: vi.fn(),
  }),
}));
vi.mock('@/renderer/hooks/ui/useLatestRef', () => ({
  useLatestRef: <T,>(value: T) => ({ current: value }),
}));
vi.mock('@/renderer/pages/conversation/platforms/useConversationCommandQueue', () => ({
  useConversationCommandQueue: () => ({
    items: [],
    isPaused: false,
    isInteractionLocked: false,
    hasPendingCommands: false,
    enqueue: enqueueMock,
    remove: vi.fn(),
    clear: vi.fn(),
    reorder: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    lockInteraction: vi.fn(),
    unlockInteraction: vi.fn(),
    resetActiveExecution: vi.fn(),
  }),
}));
vi.mock('@/renderer/pages/conversation/runtime/useConversationRuntimeView', () => ({
  useConversationRuntimeView: () => ({
    hydrated: true,
    canSendMessage: true,
    get isProcessing() {
      return runtimeViewIsProcessingRef.current;
    },
    state: 'idle',
    markSendStarted: markSendStartedMock,
    markSendAccepted: markSendAcceptedMock,
    markSendFailed: markSendFailedMock,
  }),
}));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: vi.fn().mockResolvedValue({
    extra: {
      workspace: '/tmp/workspace',
    },
  }),
}));
vi.mock('@/renderer/pages/conversation/utils/conversationCreateError', () => ({
  getConversationRuntimeWorkspaceErrorMessage: () => 'workspace failed',
  normalizeWorkspacePathErrorCode: () => undefined,
  getWorkspacePathFromErrorDetails: () => undefined,
}));
vi.mock('@/renderer/pages/conversation/utils/ensureConversationRuntime', () => ({
  ensureConversationRuntime: ensureConversationRuntimeMock,
}));
vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({
    setSendBoxHandler: setSendBoxHandlerMock,
  }),
}));
vi.mock('@/renderer/pages/team/hooks/TeamPermissionContext', () => ({
  useTeamPermission: useTeamPermissionMock,
}));
vi.mock('@/renderer/services/FileService', () => ({
  allSupportedExts: [],
}));
vi.mock('@/renderer/utils/emitter', () => ({
  emitter: {
    emit: vi.fn(),
  },
  useAddEventListener: vi.fn(),
}));
vi.mock('@/renderer/utils/file/fileSelection', () => ({
  mergeFileSelectionItems: vi.fn((items: unknown[]) => items),
}));
vi.mock('@/renderer/utils/file/messageFiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/renderer/utils/file/messageFiles')>()),
  collectChatFileRefs: () => [],
}));
vi.mock('@arco-design/web-react', () => ({
  Message: {
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
  Tag: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type='button' onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock('@icon-park/react', () => ({
  Brain: () => null,
  MagicHat: () => null,
  Shield: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translateMock }),
}));
vi.mock('@/renderer/pages/conversation/platforms/aionrs/useAionrsMessage', () => ({
  useAionrsMessage: () => ({
    thought: { subject: '', description: '' },
    running: false,
    setActiveMsgId: vi.fn(),
    setWaitingResponse: vi.fn(),
    resetState: vi.fn(),
  }),
}));
vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useAddOrUpdateMessage: () => addOrUpdateMessageMock,
}));

const modelSelection = {
  current_model: {
    provider_id: 'openai',
    model: 'gpt-4.1',
    use_model: 'openai/gpt-4.1',
  },
} as AionrsModelSelection;

describe('AionrsSendBox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mobile.enabled = false;
    mobile.files = [];
    mobile.workspaceItems = [];
    mobile.creationRequest = undefined;
    ensureConversationRuntimeMock.mockResolvedValue({ recovered: false, config_options: [], runtime: null });
    useTeamPermissionMock.mockReturnValue(null);
    draftContentRef.current = '';
    runtimeViewIsProcessingRef.current = false;
    sessionStorage.clear();
    requestInstall.mockReset().mockResolvedValue({ id: 'install-1', state: 'running' });
  });
  it('shows a text-only model hint for selected images and removes it for verified image input or media creation', async () => {
    mobile.files = ['photo.PNG'];
    const model = {
      id: 'managed',
      name: 'Cloud',
      platform: 'openai',
      base_url: '',
      api_key: '',
      use_model: 'opaque',
      managed_by: 'cloud_account',
      model_settings: { opaque: { image_input: 'unsupported' as const } },
    };
    const selection = { ...modelSelection, current_model: model };
    const view = render(<AionrsSendBox conversation_id='conv-1' modelSelection={selection} />);
    expect(await screen.findByText('conversation.chat.managedTextOnlyImages')).toBeVisible();
    expect(mobile.refreshCatalog).toHaveBeenCalledExactlyOnceWith(false);
    expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: false, sendDisabled: false }));
    view.rerender(
      <AionrsSendBox
        conversation_id='conv-1'
        modelSelection={{
          ...selection,
          current_model: { ...model, model_settings: { opaque: { image_input: 'supported' } } },
        }}
      />
    );
    expect(screen.queryByText('conversation.chat.managedTextOnlyImages')).toBeNull();
    expect(mobile.refreshCatalog).toHaveBeenCalledTimes(1);
    mobile.files = [];
    mobile.workspaceItems = [{ path: 'folder.jpg', name: 'folder.jpg', isFile: false }];
    view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={selection} />);
    expect(screen.queryByText('conversation.chat.managedTextOnlyImages')).toBeNull();
    expect(mobile.refreshCatalog).toHaveBeenCalledTimes(1);
    mobile.workspaceItems = [{ path: 'assets/picture.webp', name: 'picture.webp', isFile: true }];
    view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={selection} />);
    expect(screen.getByText('conversation.chat.managedTextOnlyImages')).toBeVisible();
    expect(mobile.refreshCatalog).toHaveBeenCalledTimes(2);
    mobile.creationRequest = { source: 'cloud', kind: 'image' } as CreationRequest;
    mobile.files = ['creative-input.jpg'];
    view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={selection} />);
    expect(screen.queryByText('conversation.chat.managedTextOnlyImages')).toBeNull();
    expect(mobile.refreshCatalog).toHaveBeenCalledTimes(2);
    expect(sendMessageInvokeMock).not.toHaveBeenCalled();
  });
  it.each(['bmp', 'SVG', 'tif', 'tiff', 'avif', 'HEIC'])(
    'identifies %s pictures as files without blocking the composer',
    async (ext) => {
      const selection = {
        ...modelSelection,
        current_model: {
          id: 'managed',
          name: 'Cloud',
          platform: 'openai',
          base_url: '',
          api_key: '',
          use_model: 'opaque',
          managed_by: 'cloud_account',
          model_settings: { opaque: { image_input: 'supported' as const } },
        },
      };
      mobile.files = ['photo.' + ext];
      const view = render(<AionrsSendBox conversation_id='conv-1' modelSelection={selection} />);
      expect(await screen.findByText('conversation.chat.managedImageAsFile')).toBeVisible();
      expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ disabled: false, sendDisabled: false })
      );
      mobile.files = ['photo.' + ext, 'second.gif'];
      view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={selection} />);
      expect(screen.getByText('conversation.chat.managedImageAsFile')).toBeVisible();
      mobile.files = ['second.gif'];
      view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={selection} />);
      expect(screen.queryByText('conversation.chat.managedImageAsFile')).toBeNull();
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
    }
  );
  it('explains a disabled managed conversation even with an unsent draft, and clears the notice on recovery', async () => {
    draftContentRef.current = 'unsent';
    const view = render(
      <AionrsSendBox
        conversation_id='conv-1'
        modelSelection={{ ...modelSelection, current_model: undefined, managedBlock: 'catalog_unavailable' }}
      />
    );
    expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: true }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'conversation.agentError.managed.catalog_unavailable.title'
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.cloudAccount.refreshCatalog' }));
    expect(mobile.refreshCatalog).toHaveBeenCalledExactlyOnceWith();
    view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: false }));
    expect(sendMessageInvokeMock).not.toHaveBeenCalled();
  });
  it('labels official and BYOK models separately in the actual mobile action sheet without sending', () => {
    mobile.enabled = true;
    const providers: IProvider[] = [
      {
        id: 'official',
        name: 'Managed',
        platform: 'openai',
        base_url: '',
        api_key: '',
        managed_by: 'cloud_account',
        models: ['plain'],
      },
      { id: 'byok', name: 'Own', platform: 'openai', base_url: '', api_key: '', models: ['own-model'] },
    ];
    render(
      <AionrsSendBox
        conversation_id='conv-1'
        modelSelection={{ ...modelSelection, providers, getAvailableModels: (p) => p.models }}
      />
    );
    expect(screen.getByText('settings.cloudAccount.official · Managed')).toBeInTheDocument();
    expect(screen.getByText('settings.cloudAccount.byok · Own')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'mobile model sheet' }));
    expect(mobile.refreshCatalog).toHaveBeenCalledWith(false);
    expect(sendMessageInvokeMock).not.toHaveBeenCalled();
  });

  it('keeps the Guid draft until the initial aionrs message is accepted', async () => {
    const draft = renderHook(() => useGuidDraft());
    act(() => draft.result.current[1]('Original prompt'));
    sessionStorage.setItem(
      'aionrs_initial_message_conv-1',
      JSON.stringify({ input: 'Original prompt', guidDraft: 'Original prompt' })
    );
    let acknowledge!: (value: unknown) => void;
    sendMessageInvokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        })
    );
    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledOnce());
    expect(draft.result.current[0]).toBe('Original prompt');
    await act(async () => acknowledge({ turn_id: 'turn-1', msg_id: 'msg-1', runtime: {} }));
    expect(draft.result.current[0]).toBe('');
  });

  it('does not clear a replacement same-text draft after its scope was reset during an in-flight send', async () => {
    const draft = renderHook(() => useGuidDraft());
    act(() => draft.result.current[1]('Same prompt'));
    sessionStorage.setItem(
      'aionrs_initial_message_conv-1',
      JSON.stringify({ input: 'Same prompt', guidDraft: 'Same prompt' })
    );
    let acknowledge!: (value: unknown) => void;
    sendMessageInvokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        })
    );
    const first = render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledOnce());
    first.unmount();
    act(() => resetGuidDraft());
    act(() => draft.result.current[1]('Same prompt'));
    await act(async () => acknowledge({ turn_id: 'turn-1', msg_id: 'msg-1', runtime: {} }));
    expect(draft.result.current[0]).toBe('Same prompt');
  });

  it('discards an initial message from an obsolete account scope before binding or sending', async () => {
    sessionStorage.setItem(
      'aionrs_initial_message_conv-1',
      JSON.stringify({
        input: 'Other account secret',
        guidDraft: 'Other account secret',
        guidDraftScope: 'expired-account-scope',
        creationRequestId: 'request-1',
        creationRequest: { source: 'local', kind: 'image' },
      })
    );
    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await act(async () => {});
    expect(bindComfy).not.toHaveBeenCalled();
    expect(sendMessageInvokeMock).not.toHaveBeenCalled();
  });

  it('binds the selected local profile snapshot before the initial Aion CLI turn', async () => {
    sessionStorage.setItem(
      'aionrs_initial_message_conv-1',
      JSON.stringify({
        input: 'generate image',
        creationRequestId: 'request-z',
        creationRequest: {
          source: 'local',
          kind: 'image',
          profileId: 'z-fp8',
          family: 'z-image',
          intent: 'generate',
          templateSnapshot: templateSnapshotFixture,
        },
      })
    );
    sendMessageInvokeMock.mockResolvedValueOnce({ turn_id: 'turn-1', msg_id: 'msg-1', runtime: {} });
    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledOnce());
    expect(bindComfy).toHaveBeenCalledWith('request-z', 'conv-1', 'z-fp8', 'z-image', 'generate', {
      source: 'local',
      kind: 'image',
      templateSnapshot: templateSnapshotFixture,
    });
    expect(bindComfy.mock.invocationCallOrder[0]).toBeLessThan(sendMessageInvokeMock.mock.invocationCallOrder[0]);
  });

  it('captures the Guid creation request before acceptance even when the live conversation changes', async () => {
    const creationRequest = {
      requestId: 'capture-request',
      id: 'h3',
      name: 'H3',
      source: 'local' as const,
      kind: 'video' as const,
      state: 'verified' as const,
      family: 'h3' as const,
      profileId: 'workflow-a',
      intent: 'generate' as const,
    };
    sessionStorage.setItem(
      'aionrs_initial_message_capture-conv',
      JSON.stringify({
        input: 'Original prompt',
        agent_context: 'Use A',
        creationRequestId: creationRequest.requestId,
        creationRequest,
      })
    );
    let acknowledge!: (value: unknown) => void;
    sendMessageInvokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        })
    );
    const onSendAccepted = vi.fn();
    render(
      <AionrsSendBox conversation_id='capture-conv' modelSelection={modelSelection} onSendAccepted={onSendAccepted} />
    );
    await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledOnce());
    const snapshot = captureCreationRetrySnapshot('capture-conv', creationRequest);
    act(() => beginComfySelectionChange('capture-conv')());
    await act(async () => acknowledge({ turn_id: 'turn', msg_id: 'message', runtime: {} }));
    expect(onSendAccepted).toHaveBeenCalledWith(
      expect.objectContaining({ input: 'Original prompt', agent_context: 'Use A', creationSnapshot: snapshot })
    );
    expect(sendMessageInvokeMock.mock.calls[0][0]).not.toHaveProperty('creationSnapshot');
  });

  it('sends the bound model-card request before installation preparation', async () => {
    sessionStorage.setItem(
      'aionrs_initial_message_conv-1',
      JSON.stringify({
        input: 'Install Qwen-Edit with comfyui-local.',
        creationRequestId: 'request-qwen',
        creationRequest: { source: 'local', kind: 'image', family: 'qwen-edit', intent: 'install' },
      })
    );
    sendMessageInvokeMock.mockResolvedValueOnce({ turn_id: 'turn-1', msg_id: 'msg-1', runtime: {} });
    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledOnce());
    expect(requestInstall).not.toHaveBeenCalled();
    expect(bindComfy.mock.invocationCallOrder[0]).toBeLessThan(sendMessageInvokeMock.mock.invocationCallOrder[0]);
    expect(sendMessageInvokeMock.mock.calls[0][0].input).toBe('Install Qwen-Edit with comfyui-local.');
  });

  it('sends the original installation goal once when optional media binding is offline', async () => {
    const stored = JSON.stringify({
      input: 'Install Qwen-Edit.',
      guidDraft: 'Install Qwen-Edit.',
      creationRequestId: 'request-qwen',
      creationRequest: { source: 'local', kind: 'image', family: 'qwen-edit', intent: 'install' },
    });
    sessionStorage.setItem('aionrs_initial_message_conv-1', stored);
    bindComfy.mockRejectedValueOnce(new Error('MEDIA_SERVICE_OFFLINE'));
    sendMessageInvokeMock.mockResolvedValueOnce({ turn_id: 'turn-1', msg_id: 'msg-1', runtime: {} });
    const view = render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledOnce());
    expect(sendMessageInvokeMock.mock.calls[0][0].input).toBe('Install Qwen-Edit.');
    expect(requestInstall).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('aionrs_initial_message_conv-1')).toBeNull();
    view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await act(async () => {});
    expect(sendMessageInvokeMock).toHaveBeenCalledOnce();
  });

  it('preserves the Guid draft after a rejected initial aionrs send', async () => {
    const draft = renderHook(() => useGuidDraft());
    act(() => draft.result.current[1]('Unsent prompt'));
    sessionStorage.setItem(
      'aionrs_initial_message_conv-1',
      JSON.stringify({ input: 'Unsent prompt', guidDraft: 'Unsent prompt' })
    );
    sendMessageInvokeMock.mockRejectedValueOnce(new Error('runtime unavailable'));
    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledOnce());
    expect(draft.result.current[0]).toBe('Unsent prompt');
    await waitFor(() =>
      expect(addOrUpdateMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'tips', content: expect.objectContaining({ type: 'error' }) }),
        true
      )
    );
  });

  it('restores the failed first goal and reference files into the composer without resending', async () => {
    sessionStorage.setItem(
      'aionrs_initial_message_conv-1',
      JSON.stringify({
        input: 'Use my reference',
        files: [{ kind: 'upload', path: 'portrait.jpg' }],
      })
    );
    sendMessageInvokeMock.mockRejectedValueOnce(new Error('runtime unavailable'));
    const view = render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(addOrUpdateMessageMock).toHaveBeenCalled());
    expect(draftMutateMock).toHaveBeenCalled();
    const updater = draftMutateMock.mock.calls.at(-1)![0];
    expect(updater({ content: '', uploadFile: [], atPath: [] })).toMatchObject({
      content: 'Use my reference',
      uploadFile: ['portrait.jpg'],
    });
    expect(updater({ content: 'new draft', uploadFile: [], atPath: [] }).content).toBe('new draft');
    view.rerender(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await act(async () => {});
    expect(sendMessageInvokeMock).toHaveBeenCalledOnce();
  });

  it('shows a binding failure in the chat while retaining the model-card goal for manual retry', async () => {
    const stored = JSON.stringify({
      input: 'Install Qwen-Edit.',
      guidDraft: 'Install Qwen-Edit.',
      creationRequestId: 'request-qwen',
      creationRequest: { source: 'local', kind: 'image', family: 'qwen-edit', intent: 'install' },
    });
    sessionStorage.setItem('aionrs_initial_message_conv-1', stored);
    bindComfy.mockRejectedValueOnce(new Error('COMFY_PROFILE_ID_MISMATCH'));
    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() =>
      expect(addOrUpdateMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'tips', content: expect.objectContaining({ type: 'error' }) }),
        true
      )
    );
    expect(sendMessageInvokeMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('aionrs_initial_message_conv-1')).toBe(stored);
  });

  it('does not warm up team session when draft content changes', async () => {
    const warmupSession = vi.fn().mockResolvedValue(undefined);
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conv-1',
      allConversationIds: ['conv-1'],
      propagateMode: vi.fn(),
      warmupSession,
    });

    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => {
      expect(warmupSession).toHaveBeenCalled();
    });
    warmupSession.mockClear();

    await act(async () => {
      screen.getByRole('button', { name: 'change' }).click();
    });

    expect(warmupSession).not.toHaveBeenCalled();
  });

  it('still warms up team session before sending', async () => {
    const warmupSession = vi.fn().mockResolvedValue(undefined);
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conv-1',
      allConversationIds: ['conv-1'],
      propagateMode: vi.fn(),
      warmupSession,
    });

    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => {
      expect(warmupSession).toHaveBeenCalled();
    });
    warmupSession.mockClear();

    await act(async () => {
      screen.getByRole('button', { name: 'send' }).click();
    });

    await waitFor(() => {
      expect(warmupSession).toHaveBeenCalledTimes(1);
    });
  });

  it('does not start standalone runtime while preparing a team conversation', async () => {
    const warmupSession = vi.fn().mockResolvedValue(undefined);
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conv-1',
      allConversationIds: ['conv-1'],
      propagateMode: vi.fn(),
      warmupSession,
    });

    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);

    await waitFor(() => {
      expect(warmupSession).toHaveBeenCalled();
    });
    expect(ensureConversationRuntimeMock).not.toHaveBeenCalled();
  });

  it('uses runtime ensure instead of legacy warmup for standalone runtime preparation', async () => {
    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);

    await waitFor(() => {
      expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1');
    });
  });

  it('suppresses visible error and preserves runtime gate for active-turn busy conflicts', async () => {
    sendMessageInvokeMock.mockRejectedValue(
      new BackendHttpError({
        method: 'POST',
        path: '/api/conversations/conv-1/messages',
        status: 409,
        body: { success: false, code: 'CONFLICT', error: 'conversation conv-1 is already running' },
      })
    );

    render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
    await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));

    await act(async () => {
      screen.getByRole('button', { name: 'send' }).click();
    });

    await waitFor(() => {
      expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1);
    });
    expect(markSendFailedMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'busy_conflict', busyKind: 'active_turn' })
    );
    expect(Message.error).not.toHaveBeenCalled();
  });

  it('passes teamRuntime.isActive and onFocus down to SendBox as active/onFocused', () => {
    const onFocus = vi.fn();
    render(
      <AionrsSendBox
        conversation_id='conv-1'
        modelSelection={modelSelection}
        teamRuntime={{ loading: false, startedAtMs: null, isActive: true, onFocus } as unknown as TeamSendBoxRuntime}
      />
    );
    const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { active?: boolean; onFocused?: () => void };
    expect(props.active).toBe(true);
    props.onFocused?.();
    expect(onFocus).toHaveBeenCalledTimes(1);
  });

  describe('mid-turn interjection controls', () => {
    it('blocks sends while the local profile binding changes', async () => {
      render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
      await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));
      let done!: () => void;
      act(() => {
        done = beginComfySelectionChange('conv-1');
      });
      expect((sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { sendDisabled?: boolean } | undefined)?.sendDisabled).toBe(
        true
      );
      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      act(() => done());
      expect((sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { sendDisabled?: boolean } | undefined)?.sendDisabled).toBe(
        false
      );
    });
    it('disables the send button and blocks Enter with a toast while replying, without implicitly enqueuing', async () => {
      runtimeViewIsProcessingRef.current = true;
      draftContentRef.current = 'hello world';

      render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
      await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { sendDisabled?: boolean };
      expect(props.sendDisabled).toBe(true);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(clearFilesMock).not.toHaveBeenCalled();
      expect(Message.warning).toHaveBeenCalledWith(
        'This agent is still working, so the message can’t be sent directly. Save it to Draft box and send it later.'
      );
    });

    it('sends normally while idle', async () => {
      runtimeViewIsProcessingRef.current = false;

      render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
      await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { sendDisabled?: boolean };
      expect(props.sendDisabled).toBe(false);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => {
        expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1);
      });
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(Message.warning).not.toHaveBeenCalled();
    });

    it('shows the add-to-draft-box entry with a non-empty draft while replying, and clicking it enqueues without executing', async () => {
      runtimeViewIsProcessingRef.current = true;
      draftContentRef.current = 'hello world';

      render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
      await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { onAddToDraft?: () => void };
      expect(props.onAddToDraft).toBeDefined();
      await act(async () => {
        props.onAddToDraft?.();
      });

      expect(enqueueMock).toHaveBeenCalledWith({ input: 'hello world', files: [], sessions: undefined });
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      expect(clearFilesMock).toHaveBeenCalled();
      const updater = draftMutateMock.mock.calls.at(-1)?.[0] as (prev: { content: string }) => { content: string };
      expect(updater({ content: 'hello world' })).toEqual(expect.objectContaining({ content: '' }));
    });

    it('carries `@@` session references into the draft box and clears them from the send box', async () => {
      // The draft box is where the references are most likely to be lost:
      // enqueue rebuilds the item, and a message that reaches the agent without
      // its session block fails silently on both sides.
      runtimeViewIsProcessingRef.current = true;
      draftContentRef.current = 'hello world';

      render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
      await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));

      type SessionProps = {
        onAddToDraft?: () => void;
        onSelectedSessionsChange?: (sessions: Array<{ id: string }>) => void;
        selectedSessions?: Array<{ id: string }>;
      };
      const latestProps = (): SessionProps => sendBoxPropsSpy.mock.calls.at(-1)?.[0] as SessionProps;

      await act(async () => {
        latestProps().onSelectedSessionsChange?.([{ id: 'conv_target' }]);
      });
      // Re-read: picking a session re-renders, so the previous props snapshot
      // holds a stale `onAddToDraft` closure over the empty selection.
      await act(async () => {
        latestProps().onAddToDraft?.();
      });

      expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ sessions: [{ id: 'conv_target' }] }));
      expect(latestProps().selectedSessions).toEqual([]);
    });

    it('shows the add-to-draft-box option while idle, as long as the draft is non-empty', async () => {
      // Visibility is keyed only to the draft, not to the agent's busy state —
      // clicking while idle is semantically fine (the queue's own mode governs).
      runtimeViewIsProcessingRef.current = false;
      draftContentRef.current = 'hello world';

      render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
      await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { onAddToDraft?: () => void };
      expect(props.onAddToDraft).toBeDefined();
    });

    it('disables the Draft box action with an empty draft, even while replying', async () => {
      runtimeViewIsProcessingRef.current = true;
      draftContentRef.current = '';

      render(<AionrsSendBox conversation_id='conv-1' modelSelection={modelSelection} />);
      await waitFor(() => expect(ensureConversationRuntimeMock).toHaveBeenCalledWith('conv-1'));

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as {
        onAddToDraft?: () => void;
        addToDraftDisabled?: boolean;
      };
      expect(props.onAddToDraft).toBeDefined();
      expect(props.addToDraftDisabled).toBe(true);
    });
  });
});
