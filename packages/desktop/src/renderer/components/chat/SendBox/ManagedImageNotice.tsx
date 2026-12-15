import type { TProviderWithModel } from '@/common/config/storage';
import { isImageFile } from '@/renderer/pages/conversation/Preview/fileUtils';
import type { FileOrFolderItem } from '@/renderer/utils/file/fileTypes';
import React from 'react';
import { useTranslation } from 'react-i18next';

type Props = {
  model?: TProviderWithModel;
  files: readonly string[];
  workspaceItems?: readonly (string | FileOrFolderItem)[];
};

/** Explain the verified input limit without reading an attachment or changing the send path. */
export const ManagedImageNotice: React.FC<Props> = ({ model, files, workspaceItems }) => {
  const { t } = useTranslation();
  if (model?.managed_by !== 'cloud_account' || model.model_settings?.[model.use_model]?.image_input !== 'unsupported')
    return null;
  const hasImage =
    files.some(isImageFile) ||
    workspaceItems?.some((item) =>
      typeof item === 'string' ? isImageFile(item) : item.isFile && isImageFile(item.path)
    );
  if (!hasImage) return null;
  return (
    <div role='status' className='mb-8px px-8px text-12px text-t-secondary'>
      {t('conversation.chat.managedTextOnlyImages')}
    </div>
  );
};
