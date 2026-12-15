import type { IMessageText, IMessageTips, TMessage } from '@/common/chat/chatLib';
import type { TProviderWithModel } from '@/common/config/storage';
import { projectFileRef } from '@/common/types/chatFile';
import { useManagedTurnRecovery } from '@/renderer/pages/conversation/platforms/aionrs/useManagedTurnRecovery';
import {
  beginComfySelectionChange,
  captureCreationRetrySnapshot,
} from '@/renderer/pages/conversation/runtime/Creation/useComfySelectionPending';
import type { CreationRequest } from '@/common/chat/document/creation/creation';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  messages: [] as TMessage[],
  gate: { hydrated: true, isProcessing: false, canSendMessage: true },
  send: vi.fn(),
}));

vi.mock('@/common', () => ({
  ipcBridge: { conversation: { sendMessage: { invoke: fixture.send } } },
}));
vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useMessageList: () => fixture.messages,
  useMessagePaginationState: () => ({}),
}));
vi.mock('@/renderer/pages/conversation/runtime/conversationRuntimeViewStore', () => ({
  getConversationRuntimeViewSnapshot: () => fixture.gate,
}));
vi.mock('@/renderer/pages/conversation/runtime/useConversationRuntimeView', () => ({
  useConversationRuntimeView: () => ({
    ...fixture.gate,
    markSendStarted: vi.fn(),
    markSendAccepted: vi.fn(),
    markSendFailed: vi.fn(),
  }),
}));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { emit: vi.fn() }, useAddEventListener: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@renderer/components/Markdown', () => ({ default: () => null }));
vi.mock('@renderer/components/base/ButlerDiagnoseButton', () => ({ default: () => null }));
vi.mock('@renderer/components/base/FeedbackButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/settings/SettingsModal/CloudAccount/Provider', () => ({
  useOptionalCloudAccount: () => null,
}));

const selectedModel = { id: 'official', use_model: 'fixture-model' } as TProviderWithModel;
const userMessage: IMessageText = {
  id: 'user-1',
  msg_id: 'user-1',
  conversation_id: 'conversation',
  position: 'right',
  type: 'text',
  content: { content: 'Original prompt' },
};
const tip: IMessageTips = {
  id: 'failed-tip',
  conversation_id: 'conversation',
  type: 'tips',
  content: {
    type: 'error',
    content: 'Failed',
    error: { message: 'Failed', code: 'USER_LLM_PROVIDER_GATEWAY_ERROR', retryable: true },
  },
  model_source: {
    kind: 'cloud_account',
    issuer: 'test',
    subject: 'user',
    provider_id: selectedModel.id,
    model: selectedModel.use_model,
    protocol: 'Responses',
  },
};

describe('Managed turn recovery', () => {
  beforeEach(() => {
    fixture.messages = [userMessage, tip];
    fixture.gate = { hydrated: true, isProcessing: false, canSendMessage: true };
    fixture.send.mockReset();
    fixture.send.mockResolvedValue({ msg_id: 'hidden-retry', turn_id: 'new-turn', runtime: {} });
  });

  it.each(['request', 'awaiting_output', 'streaming'])(
    'does not offer a duplicate send after an uncertain %s failure',
    (stage) => {
      const detail = JSON.stringify({
        type: 'openh3_managed_v1',
        stage,
        reason: 'gateway',
        time_ms: 1797305912000,
        model: selectedModel.use_model,
        protocol: 'responses',
        request_id: null,
        status: null,
      });
      fixture.messages = [
        userMessage,
        {
          ...tip,
          content: { ...tip.content, error: { ...tip.content.error!, detail } },
        },
      ];
      const { result } = renderHook(() => useManagedTurnRecovery('conversation', selectedModel, true));
      act(() =>
        result.current.setAcceptedSend({
          conversationId: 'conversation',
          userMessageId: 'user-1',
          input: 'Original prompt',
          files: [],
          creationSnapshot: captureCreationRetrySnapshot('conversation', undefined),
        })
      );
      expect(result.current.recovery).toBeUndefined();
      expect(fixture.send).not.toHaveBeenCalled();
    }
  );

  it('prefills the original text when the workflow changes without changing the text model', async () => {
    const first = {
      requestId: 'request-a',
      id: 'a',
      profileId: 'workflow-a',
      kind: 'video' as const,
      source: 'local' as const,
      name: 'A',
      state: 'verified' as const,
    };
    const { result, rerender } = renderHook(
      ({ creation }) => useManagedTurnRecovery('selection-change', selectedModel, true, creation),
      { initialProps: { creation: first } }
    );
    fixture.messages = [
      { ...userMessage, conversation_id: 'selection-change' },
      { ...tip, conversation_id: 'selection-change' },
    ];
    act(() =>
      result.current.setAcceptedSend({
        conversationId: 'selection-change',
        userMessageId: 'user-1',
        input: 'Original prompt',
        files: [],
        agent_context: 'Use workflow A',
        creationSnapshot: captureCreationRetrySnapshot('selection-change', first),
      })
    );
    rerender({ creation: { ...first, profileId: 'workflow-b' } });
    expect(result.current.recovery?.action.kind).toBe('prefill');
    await act(async () => result.current.recovery?.action.onClick());
    expect(fixture.send).not.toHaveBeenCalled();
    expect(result.current.draft?.text).toBe('Original prompt');
  });

  it('blocks a saved retry callback during binding and invalidates it after binding even with stale cached selection', async () => {
    const { result } = renderHook(() => useManagedTurnRecovery('pending-selection', selectedModel, true));
    act(() =>
      result.current.setAcceptedSend({
        conversationId: 'pending-selection',
        userMessageId: 'user-1',
        input: 'Original prompt',
        files: [],
        creationSnapshot: captureCreationRetrySnapshot('pending-selection', undefined),
      })
    );
    const oldAction = result.current.recovery!.action;
    let finish!: () => void;
    act(() => {
      finish = beginComfySelectionChange('pending-selection');
    });
    expect(result.current.recovery?.action.disabled).toBe(true);
    await act(async () => oldAction.onClick());
    expect(fixture.send).not.toHaveBeenCalled();
    act(() => finish());
    expect(result.current.recovery?.action.kind).toBe('prefill');
    await act(async () => oldAction.onClick());
    expect(fixture.send).not.toHaveBeenCalled();
    expect(result.current.draft?.text).toBe('Original prompt');
  });

  it.each(['request', 'profile', 'workflow', 'mode', 'revision', 'model-set', 'removed', 'added'])(
    'prefills instead of sending old private context after the %s selection changes',
    async (field) => {
      const first: CreationRequest = {
        requestId: 'request',
        id: 'h3',
        name: 'H3',
        source: 'local',
        kind: 'video',
        state: 'verified',
        profileId: 'profile-a',
        modelConstraint: {
          modelSetId: 'models',
          selectionRevision: 1,
          workflowMode: 'fixed',
          fixedWorkflowId: 'workflow-a',
        },
      };
      const next: CreationRequest = { ...first, modelConstraint: { ...first.modelConstraint! } };
      if (field === 'request') next.requestId = 'request-b';
      if (field === 'profile') next.profileId = 'profile-b';
      if (field === 'workflow') next.modelConstraint!.fixedWorkflowId = 'workflow-b';
      if (field === 'mode') next.modelConstraint!.workflowMode = 'auto';
      if (field === 'revision') next.modelConstraint!.selectionRevision = 2;
      if (field === 'model-set') next.modelConstraint!.modelSetId = 'models-b';
      const { result, rerender } = renderHook(
        ({ creation }: { creation?: CreationRequest }) =>
          useManagedTurnRecovery('conversation', selectedModel, true, creation),
        { initialProps: { creation: field === 'added' ? undefined : first } }
      );
      act(() =>
        result.current.setAcceptedSend({
          conversationId: 'conversation',
          userMessageId: 'user-1',
          input: 'Original prompt',
          files: [],
          agent_context: 'Use workflow A',
          creationSnapshot: captureCreationRetrySnapshot('conversation', field === 'added' ? undefined : first),
        })
      );
      const staleAction = result.current.recovery!.action;
      rerender({ creation: field === 'removed' ? undefined : next });
      expect(result.current.recovery?.action.kind).toBe('prefill');
      await act(async () => staleAction.onClick());
      expect(fixture.send).not.toHaveBeenCalled();
      expect(result.current.draft?.text).toBe('Original prompt');
    }
  );

  it('does not invalidate a captured retry when another conversation changes its workflow', async () => {
    const { result } = renderHook(() => useManagedTurnRecovery('conversation', selectedModel, true));
    act(() =>
      result.current.setAcceptedSend({
        conversationId: 'conversation',
        userMessageId: 'user-1',
        input: 'Original prompt',
        files: [],
        creationSnapshot: captureCreationRetrySnapshot('conversation', undefined),
      })
    );
    act(() => beginComfySelectionChange('other-conversation')());
    expect(result.current.recovery?.action.kind).toBe('resend');
    await act(async () => result.current.recovery?.action.onClick());
    expect(fixture.send).toHaveBeenCalledOnce();
  });

  it('submits a captured prompt with its original refs once and supersedes the failed tip', async () => {
    const files = [projectFileRef('project', 'image.png')];
    const sessions = [{ id: 'another-session' }];
    const { result } = renderHook(() => useManagedTurnRecovery('conversation', selectedModel, true));
    act(() =>
      result.current.setAcceptedSend({
        conversationId: 'conversation',
        userMessageId: 'user-1',
        input: 'Original prompt',
        files,
        sessions,
        creationSnapshot: captureCreationRetrySnapshot('conversation', undefined),
      })
    );
    await act(async () => {
      const action = result.current.recovery?.action;
      expect(action?.kind).toBe('resend');
      action?.onClick();
      action?.onClick();
    });
    expect(fixture.send).toHaveBeenCalledExactlyOnceWith({
      conversation_id: 'conversation',
      input: 'Original prompt',
      files,
      sessions,
      hidden: true,
    });
    expect(result.current.supersededTipIds?.has(tip.id)).toBe(true);
    expect(result.current.recovery).toBeUndefined();
  });

  it('prefills a historical prompt without reusing serialized attachment paths', () => {
    fixture.messages = [
      { ...userMessage, content: { content: 'Original prompt\n\n[[AION_FILES]]\n/stored/image.png' } },
      tip,
    ];
    const { result } = renderHook(() => useManagedTurnRecovery('conversation', selectedModel, true));
    expect(result.current.recovery?.action.kind).toBe('prefill');
    act(() => result.current.recovery?.action.onClick());
    expect(result.current.draft?.text).toBe('Original prompt');
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('preserves exact in-memory agent context when resending an accepted creation request', async () => {
    const { result } = renderHook(() => useManagedTurnRecovery('conversation', selectedModel, true));
    act(() =>
      result.current.setAcceptedSend({
        conversationId: 'conversation',
        userMessageId: 'user-1',
        input: 'Original prompt',
        files: [],
        agent_context: 'Private creation settings for this accepted request',
        creationSnapshot: captureCreationRetrySnapshot('conversation', undefined),
      })
    );
    await act(async () => result.current.recovery?.action.onClick());
    expect(fixture.send).toHaveBeenCalledExactlyOnceWith({
      conversation_id: 'conversation',
      input: 'Original prompt',
      files: [],
      sessions: undefined,
      hidden: true,
      agent_context: 'Private creation settings for this accepted request',
    });
    expect(result.current.draft).toBeUndefined();
  });

  it('prefills a restored creation prompt without recreating or sending hidden settings', () => {
    fixture.messages = [
      {
        ...userMessage,
        content: { ...userMessage.content, creation_settings: { kind: 'image', source: 'local', model: 'qwen' } },
      },
      tip,
    ];
    const { result } = renderHook(() => useManagedTurnRecovery('conversation', selectedModel, true));
    expect(result.current.recovery?.action.kind).toBe('prefill');
    act(() => result.current.recovery?.action.onClick());
    expect(result.current.draft).toEqual({ conversationId: 'conversation', text: 'Original prompt' });
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('prefills a historical prompt without an exact accepted record only for the current turn and selected model', () => {
    const { result, rerender } = renderHook(({ model }) => useManagedTurnRecovery('conversation', model, true), {
      initialProps: { model: selectedModel },
    });
    expect(result.current.recovery?.action.kind).toBe('prefill');
    act(() => result.current.recovery?.action.onClick());
    expect(result.current.draft?.text).toBe('Original prompt');
    expect(fixture.send).not.toHaveBeenCalled();
    rerender({ model: { ...selectedModel, use_model: 'changed-model' } });
    expect(result.current.recovery).toBeUndefined();
    fixture.messages.push({ ...userMessage, id: 'newer-user' });
    rerender({ model: selectedModel });
    expect(result.current.recovery).toBeUndefined();
  });
});
