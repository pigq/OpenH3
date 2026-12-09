/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { IMessagePermission } from '@/common/chat/chatLib';
import { permissionLabelParams } from '@/common/chat/approval/approvalTypes';
import React, { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { PermissionRequestPanel } from './PermissionRequestPanel';
import {
  classifyLegacyPermission,
  classifyAcpPermission,
  normalizePermissionOperationKind,
  type PermissionPanelOption,
} from './permissionOptions';

type MessagePermissionProps = {
  message: IMessagePermission;
};

const MessagePermission: React.FC<MessagePermissionProps> = React.memo(({ message }) => {
  const { t } = useTranslation();
  const content = message.content || ({} as IMessagePermission['content']);
  const { id: confirmationId, description, title, action, call_id, command_type } = content;
  const options = Array.isArray(content.options) ? content.options : [];
  const presentation = content.presentation;
  const displayTitle = presentation
    ? t(presentation.title_key, {
        ...presentation.title_params,
        defaultValue: title || action,
      })
    : title || description || t('messages.permissionRequest');
  const noticeParams = options
    .map((option) => permissionLabelParams(option?.params))
    .find((params) => params.persistenceUnavailable);

  const panelOptions = useMemo<PermissionPanelOption[]>(
    () =>
      options.map((option, index) => {
        const value = option ? String(option.value) : '';
        const fallbackId = `option_${index}`;
        const label = option?.label || `${t('messages.option')} ${index + 1}`;
        return {
          id: `${value || fallbackId}:${index}`,
          value,
          label: t(label, {
            ...permissionLabelParams(option?.params),
            defaultValue: label,
          }),
          intent: option?.kind ? classifyAcpPermission(option.kind) : classifyLegacyPermission(value),
          testId: `message-permission-option-${value || fallbackId}`,
        };
      }),
    [options, t]
  );

  const handleConfirm = useCallback(
    async (selectedValue: string) => {
      await ipcBridge.conversation.confirmation.confirm.invoke({
        conversation_id: message.conversation_id,
        call_id,
        msg_id: message.msg_id || '',
        data: {
          value: selectedValue,
          ...(confirmationId ? { confirmation_id: confirmationId } : {}),
        },
        always_allow: panelOptions.find((option) => option.value === selectedValue)?.intent === 'allow-always',
      });
    },
    [call_id, confirmationId, message.conversation_id, message.msg_id, panelOptions]
  );

  return (
    <PermissionRequestPanel
      requestKey={`${message.id}:${call_id}:${confirmationId || ''}`}
      testIdPrefix='message-permission'
      title={displayTitle}
      description={!presentation && description && description !== displayTitle ? description : undefined}
      operationKind={presentation?.operation ?? normalizePermissionOperationKind(action)}
      detail={presentation?.detail ?? command_type}
      detailLabelKey={presentation?.detail_label_key}
      options={panelOptions}
      notice={noticeParams?.persistenceUnavailable}
      noticeParams={noticeParams}
      onConfirm={handleConfirm}
    />
  );
});

export { PermissionRequestPanel } from './PermissionRequestPanel';
export {
  classifyAcpPermission,
  classifyLegacyPermission,
  getPermissionOptionsIdentity,
  getSafePermissionOptionId,
  normalizePermissionOperationKind,
} from './permissionOptions';
export type { PermissionIntent, PermissionOperationKind, PermissionPanelOption } from './permissionOptions';
export default MessagePermission;
