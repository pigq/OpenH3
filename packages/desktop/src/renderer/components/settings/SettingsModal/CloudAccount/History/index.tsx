import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TMessage } from '@/common/chat/chatLib';
import { Tooltip } from '@arco-design/web-react';

/** Top-level server provenance is display-only. Message content and current selection carry no historical authority. */
export const ModelSource: React.FC<{ message: TMessage }> = ({ message }) => {
  const { t } = useTranslation();
  const source = message.model_source;
  if (message.position !== 'left' || message.type !== 'text') return null;
  const known = source?.kind === 'cloud_account' || source?.kind === 'byok';
  return (
    <Tooltip content={t('settings.cloudAccount.sourceDisclaimer')}>
      <span
        tabIndex={0}
        className='text-12px text-t-secondary mb-4px [overflow-wrap:anywhere]'
        data-testid='historical-model-source'
      >
        {known
          ? `${t(`settings.cloudAccount.${source.kind === 'cloud_account' ? 'official' : 'byok'}`)} · ${source.model}`
          : t('settings.cloudAccount.unknownSource')}
      </span>
    </Tooltip>
  );
};
