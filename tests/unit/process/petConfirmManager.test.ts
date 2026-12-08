import { beforeEach, describe, expect, it, vi } from 'vitest';
import { submitPetConfirmationResponse } from '@process/pet/petConfirmationResponse';
import type { IConfirmation } from '@/common/chat/chatLib';

const { handlers, invoke } = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, data: unknown) => void>(),
  invoke: vi.fn(async () => undefined),
}));
vi.mock('electron', () => ({
  app: {},
  BrowserWindow: vi.fn(),
  screen: {},
  ipcMain: {
    on: (name: string, handler: (_event: unknown, data: unknown) => void) => handlers.set(name, handler),
    removeAllListeners: (name: string) => handlers.delete(name),
  },
}));
vi.mock('@/common', () => ({
  ipcBridge: { conversation: { confirmation: { confirm: { invoke }, remove: { emit: vi.fn() } } } },
}));
vi.mock('@process/services/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@process/bridge/themeBridge', () => ({ getCachedTheme: vi.fn(), onThemeChanged: vi.fn() }));

import { destroyPetConfirmManager, initPetConfirmManager } from '@process/pet/petConfirmManager';

describe('pet confirmation response contract', () => {
  beforeEach(() => {
    destroyPetConfirmManager();
    invoke.mockClear();
    initPetConfirmManager({ x: 0, y: 0, width: 100, height: 100 });
  });

  it.each(['proceed_always', 'proceed_always_tool', 'proceed_always_server', 'allow_always'])(
    'forwards %s as an Always decision bound to its original generation',
    (value) => {
      handlers.get('pet:confirm-respond')?.(undefined, {
        conversation_id: 'conv-1',
        msg_id: 'generation-1',
        call_id: 'provider-call',
        data: value,
      });

      expect(invoke).toHaveBeenCalledWith({
        conversation_id: 'conv-1',
        msg_id: 'generation-1',
        call_id: 'provider-call',
        data: { value, confirmation_id: 'generation-1' },
        always_allow: true,
      });
    }
  );

  it.each(['proceed_once', 'cancel'])('keeps %s a one-time response', (value) => {
    handlers.get('pet:confirm-respond')?.(undefined, {
      conversation_id: 'conv-1',
      msg_id: 'generation-1',
      call_id: 'provider-call',
      data: value,
    });

    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { value, confirmation_id: 'generation-1' },
        always_allow: false,
      })
    );
  });
});
const confirmation = (id = 'generation-1'): IConfirmation<string> & { conversation_id: string } => ({
  id,
  conversation_id: 'conv-1',
  call_id: 'call-1',
  description: 'Run git',
  options: [{ value: 'proceed_always', label: 'Always allow git', kind: 'allow_always' }],
});
const response = { conversation_id: 'conv-1', msg_id: 'generation-1', call_id: 'call-1', data: 'proceed_always' };

describe('pet response acknowledgment lifecycle', () => {
  it('keeps the pending generation and window until Core acknowledges the response', async () => {
    const pending = new Map([['generation-1', confirmation()]]);
    let acknowledge: (() => void) | undefined;
    const invoke = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          acknowledge = resolve;
        })
    );
    const closeWindow = vi.fn();
    const accepted = vi.fn(() => closeWindow());
    const failed = vi.fn();
    const result = submitPetConfirmationResponse(response, { pending, invoke, accepted, failed });

    expect(pending.has('generation-1')).toBe(true);
    expect(accepted).not.toHaveBeenCalled();
    expect(closeWindow).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    acknowledge?.();
    await result;
    expect(pending.has('generation-1')).toBe(false);
    expect(accepted).toHaveBeenCalledWith({ conversation_id: 'conv-1', id: 'generation-1' });
    expect(closeWindow).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed durable write retryable and restores the same generation', async () => {
    const card = confirmation();
    const pending = new Map([['generation-1', card]]);
    const invoke = vi.fn().mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValueOnce(undefined);
    const accepted = vi.fn();
    const failed = vi.fn();
    const context = { pending, invoke, accepted, failed };

    await submitPetConfirmationResponse(response, context);
    expect(pending.get('generation-1')).toBe(card);
    expect(failed).toHaveBeenCalledWith(card, expect.any(Error));
    expect(accepted).not.toHaveBeenCalled();
    await submitPetConfirmationResponse(response, context);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(pending.size).toBe(0);
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('does not remove or redisplay a replacement generation after a delayed response', async () => {
    const pending = new Map([['generation-1', confirmation()]]);
    let acknowledge: (() => void) | undefined;
    const invoke = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          acknowledge = resolve;
        })
    );
    const accepted = vi.fn();
    const failed = vi.fn();
    const result = submitPetConfirmationResponse(response, { pending, invoke, accepted, failed });
    pending.delete('generation-1');
    const replacement = confirmation('generation-2');
    pending.set(replacement.id, replacement);
    acknowledge?.();
    await result;

    expect(pending.get('generation-2')).toBe(replacement);
    expect(accepted).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  it('removes only the acknowledged generation while a replacement keeps the window open', async () => {
    const pending = new Map([['generation-1', confirmation()]]);
    let acknowledge: (() => void) | undefined;
    const invoke = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          acknowledge = resolve;
        })
    );
    const closeWindow = vi.fn();
    const accepted = vi.fn(() => {
      if (pending.size === 0) closeWindow();
    });
    const failed = vi.fn();
    const result = submitPetConfirmationResponse(response, { pending, invoke, accepted, failed });
    const replacement = confirmation('generation-2');
    pending.set(replacement.id, replacement);
    acknowledge?.();
    await result;

    expect(pending.has('generation-1')).toBe(false);
    expect(pending.get(replacement.id)).toBe(replacement);
    expect(accepted).toHaveBeenCalledWith({ conversation_id: 'conv-1', id: 'generation-1' });
    expect(closeWindow).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  it('does not restore an old failed generation over a newer request for the same provider call', async () => {
    const original = confirmation();
    const pending = new Map([['generation-1', original]]);
    let rejectResponse: ((error: Error) => void) | undefined;
    const invoke = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectResponse = reject;
        })
    );
    const accepted = vi.fn();
    const failed = vi.fn();
    const result = submitPetConfirmationResponse(response, { pending, invoke, accepted, failed });
    const replacement = confirmation('generation-2');
    pending.set(replacement.id, replacement);
    rejectResponse?.(new Error('request superseded'));
    await result;

    expect(pending.get(original.id)).toBe(original);
    expect(pending.get(replacement.id)).toBe(replacement);
    expect(accepted).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });
});
