import { ipcBridge } from '@/common';
import { joinPath } from '@/common/chat/chatLib';
import { LoadingTwo } from '@icon-park/react';
import React, { useEffect, useMemo, useState } from 'react';
import { useConversationContextSafe } from '@renderer/hooks/context/ConversationContext';
import { iconColors } from '@/renderer/styles/colors';
import ConversationImage from './ConversationImage';
import { FileActions } from '../files/FileActions';

const LocalImageView: React.FC<{
  src: string;
  alt: string;
  className?: string;
}> = ({ src, alt, className }) => {
  const [image, setImage] = useState<{ path: string; root: string; url: string | null }>();
  // Resolve relative image paths (e.g. ![](./chart.png)) against the conversation
  // workspace = the agent cwd, and pass it as the fs sandbox workspace. Outside a
  // conversation (settings markdown) there is no workspace, so the src is sent
  // through unchanged — matching the previous default root of ''.
  const root = useConversationContextSafe()?.workspace ?? '';

  const absolutePath = useMemo(() => {
    if (!root) return src;
    if (
      src.startsWith('http') ||
      src.startsWith('data:') ||
      src.startsWith('/') ||
      src.startsWith('file:') ||
      src.startsWith('\\') ||
      /^[A-Za-z]:/.test(src)
    ) {
      return src;
    }
    return joinPath(root, src);
  }, [src, root]);

  useEffect(() => {
    let active = true;
    const finish = (url: string | null) => {
      if (active) setImage({ path: absolutePath, root, url });
    };
    ipcBridge.fs.getImageBase64
      .invoke({ path: absolutePath, workspace: root || undefined })
      .then((base64) => {
        finish(base64 && /^data:image\/[a-z0-9.+-]+;base64,/i.test(base64) ? base64 : null);
      })
      .catch(() => finish(null));
    return () => {
      active = false;
    };
  }, [absolutePath, root]);
  const loading = image?.path !== absolutePath || image?.root !== root;
  if (loading)
    return (
      <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
        <LoadingTwo
          className='loading'
          style={{ display: 'flex' }}
          theme='outline'
          size='14'
          fill={iconColors.primary}
          strokeWidth={2}
        />
        <span>{alt}</span>
      </span>
    );
  // A rejected or unavailable path must never become a browser file request.
  if (!image?.url) return <span>{alt}</span>;
  return (
    <FileActions
      file={{ kind: 'local', path: absolutePath }}
      path={absolutePath}
      name={absolutePath.split(/[\\/]/).pop() || alt}
      directory={false}
    >
      <ConversationImage src={image.url} alt={alt} className={className} />
    </FileActions>
  );
};

export default LocalImageView;
