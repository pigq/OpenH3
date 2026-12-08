import type { IConfirmation, TMessage } from '@/common/chat/chatLib';
import { describe, expect, it } from 'vitest';
import {
  buildPendingConfirmationMessage,
  hasPermissionMessageForCallId,
  removePermissionMessage,
} from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';

const confirmation: IConfirmation<string> = {
  id: 'tool-1',
  call_id: 'tool-1',
  title: 'Write file',
  description: 'Write /tmp/current_time.txt',
  command_type: 'edit',
  options: [{ label: 'Allow', value: 'allow_once' }],
};

const acpPermission: TMessage = {
  id: 'live-acp-permission',
  conversation_id: 'conv-1',
  type: 'acp_permission',
  position: 'left',
  content: {
    session_id: 'session-1',
    tool_call: { tool_call_id: 'tool-1', kind: 'read', title: 'Read file' },
    options: [{ option_id: 'allow_always', name: 'Allow reading files always', kind: 'allow_always' }],
  },
};

describe('pending confirmations recovery', () => {
  it('builds a permission message with stable msg_id from confirmation id', () => {
    const message = buildPendingConfirmationMessage('conv-1', confirmation);

    expect(message.type).toBe('permission');
    expect(message.conversation_id).toBe('conv-1');
    expect(message.msg_id).toBe('confirmation:tool-1');
    expect(message.content.call_id).toBe('tool-1');
  });

  it('detects existing permission messages by call_id', () => {
    const list = [buildPendingConfirmationMessage('conv-1', confirmation)];

    expect(hasPermissionMessageForCallId(list, 'tool-1')).toBe(true);
    expect(hasPermissionMessageForCallId(list, 'tool-2')).toBe(false);
  });

  it('recognizes a live ACP card so recovery does not add a duplicate generic card', () => {
    expect(hasPermissionMessageForCallId([acpPermission], 'tool-1')).toBe(true);
    expect(hasPermissionMessageForCallId([acpPermission], 'tool-2')).toBe(false);
  });

  it('removes the live ACP card when its pending confirmation is resolved', () => {
    expect(removePermissionMessage([acpPermission], { id: 'tool-1', call_id: 'tool-1' })).toEqual([]);
  });

  it('preserves canonical scoped labels and interpolation params in recovered options', () => {
    const scopedConfirmation: IConfirmation<string> = {
      ...confirmation,
      action: 'execute',
      command_type: 'git',
      options: [
        {
          label: 'messages.confirmation.yesAlwaysAllowCommand',
          params: { command: 'git' },
          value: 'allow_always',
        },
      ],
    };
    const message = buildPendingConfirmationMessage('conv-1', scopedConfirmation);

    expect(message.type).toBe('permission');
    expect(message.content).toEqual(scopedConfirmation);
  });

  it('removes recovered permission messages by confirmation id or call_id', () => {
    const list = [
      buildPendingConfirmationMessage('conv-1', confirmation),
      { id: 'text-1', type: 'text', conversation_id: 'conv-1', content: { content: 'hello' } },
    ] as TMessage[];

    const result = removePermissionMessage(list, { id: 'tool-1', call_id: 'tool-1' });

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('text');
  });
});
