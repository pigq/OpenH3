import type { TProviderWithModel } from '@/common/config/storage';
import { useOptionalCloudAccount } from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';
import { getFileExtension, isImageFile } from '@/renderer/pages/conversation/Preview/fileUtils';
import type { FileOrFolderItem } from '@/renderer/utils/file/fileTypes';
import React, { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

type Props = {
  model?: TProviderWithModel;
  files: readonly string[];
  workspaceItems?: readonly (string | FileOrFolderItem)[];
};

// Match aion_types::message::extension_to_image_media_type. A previewable
// attachment is not necessarily eligible for direct image input.
const DIRECT_FORMATS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);

/** Explain the last verified input limit without reading or uploading an attachment. */
export const ManagedImageNotice: React.FC<Props> = ({ model, files, workspaceItems }) => {
  const { t } = useTranslation();
  const cloud = useOptionalCloudAccount();
  const managed = model?.managed_by === 'cloud_account';
  const images = useMemo(() => {
    if (!managed) return [];
    const paths = [...files];
    for (const item of workspaceItems ?? []) {
      if (typeof item === 'string') paths.push(item);
      else if (item.isFile) paths.push(item.path);
    }
    return paths.filter((path) => isImageFile(path) || /\.hei[cf]$/i.test(path));
  }, [managed, files, workspaceItems]);
  const previous = useRef<{ selection: string; paths: Set<string> } | undefined>(undefined);
  const selection = JSON.stringify([cloud?.accountKey, model?.id, model?.use_model]);
  const refresh = cloud?.refreshCatalog;
  useEffect(() => {
    const prior = previous.current;
    previous.current = { selection, paths: new Set(images) };
    // Only a new image or selection needs a check. Core and the account
    // provider own freshness, in-flight coalescing and rate limits.
    if (images.length && (selection !== prior?.selection || images.some((path) => !prior.paths.has(path))))
      void refresh?.(false);
  }, [images, selection, refresh]);
  if (!images.length) return null;
  const textOnly = model?.model_settings?.[model.use_model]?.image_input === 'unsupported';
  const fileOnly = images.some((path) => !DIRECT_FORMATS.has(getFileExtension(path)));
  if (!textOnly && !fileOnly) return null;
  return (
    <div role='status' className='mb-8px px-8px text-12px text-t-secondary'>
      {textOnly && <div>{t('conversation.chat.managedTextOnlyImages')}</div>}
      {fileOnly && <div>{t('conversation.chat.managedImageAsFile')}</div>}
    </div>
  );
};
