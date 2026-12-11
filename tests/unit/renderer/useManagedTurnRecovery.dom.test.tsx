import type { IMessageText, IMessageTips, TMessage } from '@/common/chat/chatLib';
import type { TProviderWithModel } from '@/common/config/storage';
import { projectFileRef } from '@/common/types/chatFile';
import { useManagedTurnRecovery } from '@/renderer/pages/conversation/platforms/aionrs/useManagedTurnRecovery';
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
