/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MarkdownView from '@/renderer/components/Markdown';
import { ConversationProvider } from '@/renderer/hooks/context/ConversationContext';
import { RenderedMediaProvider, useRegisterRenderedMedia } from '@/renderer/components/Markdown/RenderedMediaContext';

const copyTextMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const downloadFileMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  getBaseUrl: () => 'http://127.0.0.1:3000',
}));

vi.mock('@/renderer/components/Markdown/ShadowView', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/renderer/components/Markdown/CodeBlock', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <code>{children}</code>,
}));

vi.mock('@/renderer/components/media/LocalImageView', () => ({
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}));

vi.mock('@/renderer/utils/chat/latexDelimiters', () => ({
  convertLatexDelimiters: (text: string) => text,
}));

vi.mock('@/renderer/utils/platform', () => ({
  openExternalUrl: vi.fn(),
  isElectronDesktop: () => false,
}));

vi.mock('@/renderer/utils/ui/clipboard', () => ({
  copyText: copyTextMock,
}));

vi.mock('@/renderer/utils/file/download', () => ({
  downloadFileFromRef: downloadFileMock,
}));

vi.mock('@arco-design/web-react', () => ({
  Button: ({
    children,
    icon,
    loading,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon?: React.ReactNode; loading?: boolean }) => (
    <button type='button' disabled={loading} {...props}>
      {icon}
      {children}
    </button>
  ),
  Message: {
    error: vi.fn(),
    success: vi.fn(),
  },
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Image: { PreviewGroup: ({ srcList }: { srcList: string[] }) => <span role='dialog' data-src={srcList[0]} /> },
  Menu: Object.assign(({ children }: React.PropsWithChildren) => <div role='menu'>{children}</div>, {
    Item: ({ children, disabled, onClick }: React.PropsWithChildren<{ disabled?: boolean; onClick: () => void }>) => (
      <button role='menuitem' disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
  }),
}));

vi.mock('@icon-park/react', () => ({
  Copy: () => <span data-testid='copy-icon' />,
  PreviewOpen: () => <span />,
  FolderOpen: () => <span />,
  Download: () => <span />,
  MoreOne: () => <span />,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

describe('MarkdownView local file links', () => {
  it.each(['again', ''])(
    'keeps an image with alt %s from a different directory despite a same-name result card',
    (alt) => {
      const saved = '/workspace/first/image.png';
      const sources = [saved];
      function ExistingCard() {
        useRegisterRenderedMedia('generated-image', sources);
        return <img src={saved} alt='result card' />;
      }
      const { container } = render(
        <RenderedMediaProvider>
          <ExistingCard />
          <MarkdownView
            generatedImagePaths={new Map([['image.png', saved]])}
          >{`![${alt}](/workspace/second/image.png)`}</MarkdownView>
        </RenderedMediaProvider>
      );
      expect(container.querySelector('img[src="/workspace/second/image.png"]')).toHaveAttribute('alt', alt);
      expect(container.querySelectorAll('img')).toHaveLength(2);
    }
  );
  it('opens and downloads the exact Windows image reported by the generation tool', async () => {
    const onOpen = vi.fn();
    const name = 'img-1795578249176.png';
    const savedPath = 'D:\\QA\\profile\\workspace\\' + name;
    const realPath = 'D:/QA/profile/workspace/' + name;
    render(
      <MarkdownView generatedImagePaths={new Map([[name, savedPath]])} onLocalFileLink={onOpen}>
        {`[Image](D:/QA/hhaiapi/profile/workspace/${name})`}
      </MarkdownView>
    );
    fireEvent.click(screen.getByRole('button', { name }));
    expect(onOpen).toHaveBeenCalledWith(realPath, expect.objectContaining({ filePath: realPath }));
    fireEvent.click(screen.getByRole('button', { name: 'preview.downloadFile' }));
    await waitFor(() => expect(downloadFileMock).toHaveBeenCalledWith({ kind: 'local', path: realPath }, name));
  });

  it('shows standalone output files as cards with preview and download actions', async () => {
    const onOpen = vi.fn();
    const { container } = render(
      <MarkdownView onLocalFileLink={onOpen}>
        {
          '- [Budget](C:/out/budget.xlsx)\n- [Website](C:/out/index.html)\n- See [draft](C:/out/draft.md) for details.\n- [Source](C:/out/index.html#L5)'
        }
      </MarkdownView>
    );

    const cards = container.querySelectorAll('.markdown-output-file');
    expect(cards).toHaveLength(2);
    const card = within(cards[0] as HTMLElement);
    expect(card.getByText('Budget')).toBeInTheDocument();
    fireEvent.click(card.getByRole('button', { name: 'budget.xlsx' }));
    expect(onOpen).toHaveBeenCalledWith('C:/out/budget.xlsx', expect.any(Object));
    fireEvent.click(card.getByRole('button', { name: 'preview.downloadFile' }));
    await waitFor(() =>
      expect(downloadFileMock).toHaveBeenCalledWith({ kind: 'local', path: 'C:/out/budget.xlsx' }, 'budget.xlsx')
    );
    expect(screen.getByRole('button', { name: 'draft.md' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Source L5' })).toBeInTheDocument();
  });

  it('opens file actions from the overflow button and restores focus when dismissed', async () => {
    render(<MarkdownView>{'[report.xlsx](C:/out/report.xlsx)'}</MarkdownView>);
    const overflow = screen.getByRole('button', { name: 'common.more' });
    overflow.focus();
    fireEvent.click(overflow);
    const copyPath = screen.getByRole('menuitem', { name: 'preview.copyPath' });
    expect(overflow).toHaveAttribute('aria-expanded', 'true');
    expect(copyPath).toHaveFocus();
    fireEvent.keyDown(copyPath, { key: 'Escape' });
    expect(overflow).toHaveFocus();
    expect(overflow).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(overflow);
    fireEvent.click(screen.getByRole('menuitem', { name: 'preview.copyPath' }));
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith('C:/out/report.xlsx'));
  });

  it('converts local HTML video delivery to the same file player without executing HTML attributes', () => {
    const path = 'D:/生成结果/clip.mp4';
    const { container } = render(
      <MarkdownView
        onLocalFileLink={vi.fn()}
      >{`<video controls src="${path}" onerror="alert(1)"></video>`}</MarkdownView>
    );
    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    expect(new URL(video!.getAttribute('src')!).searchParams.get('path')).toBe(path);
    expect(video).not.toHaveAttribute('onerror');
    expect(container.textContent).not.toContain('<video');
  });

  it('leaves video examples inside code blocks as code', () => {
    const { container } = render(<MarkdownView>{'```html\n<video src="D:/clip.mp4"></video>\n```'}</MarkdownView>);
    expect(container.querySelector('video')).toBeNull();
    expect(container.querySelector('code')).toHaveTextContent('<video');
  });
  it('opens relative document deliveries using the conversation workspace', () => {
    const onOpen = vi.fn();
    render(
      <ConversationProvider value={{ conversation_id: 'files', type: 'aionrs', workspace: 'C:/项目/活动' }}>
        <MarkdownView onLocalFileLink={onOpen}>{'[下载繁體預算](./交付/經費預算表.docx)'}</MarkdownView>
      </ConversationProvider>
    );
    expect(screen.getByText('下载繁體預算')).toBeInTheDocument();
    expect(screen.getByTestId('file-type-icon-file')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '經費預算表.docx' }));
    expect(onOpen).toHaveBeenCalledWith('C:/项目/活动/交付/經費預算表.docx', expect.any(Object));
  });

  it('keeps encoded hash characters and file URL hosts in clickable deliveries', () => {
    const onOpen = vi.fn();
    render(<MarkdownView onLocalFileLink={onOpen}>{'[预算文件](file://server/share/预算%20%231.docx)'}</MarkdownView>);
    fireEvent.click(screen.getByRole('button', { name: '预算 #1.docx' }));
    expect(onOpen).toHaveBeenCalledWith('//server/share/预算 #1.docx', expect.any(Object));
  });

  beforeEach(() => {
    copyTextMock.mockClear();
  });

  it('plays an edited local video link inline through the file stream and retains its file action', () => {
    const path = 'C:/Users/pc05/Documents/生成视频/三款转场 24秒.mp4';
    const onOpen = vi.fn();
    const { container } = render(<MarkdownView onLocalFileLink={onOpen}>{`[播放合成视频](<${path}>)`}</MarkdownView>);
    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    const url = new URL(video!.getAttribute('src')!);
    expect(url.pathname).toBe('/api/fs/stream');
    expect(url.searchParams.get('path')).toBe(path);
    expect(video).toHaveAttribute('controls');
    expect(video).toHaveAttribute('preload', 'metadata');
    expect(video).toHaveStyle({ maxHeight: 'min(420px, 52dvh)', objectFit: 'contain' });
    Object.defineProperties(video!, {
      videoWidth: { value: 608 },
      videoHeight: { value: 352 },
      duration: { value: 24 },
    });
    fireEvent.loadedMetadata(video!);
    expect(screen.getByText(/608 × 352/)).toBeInTheDocument();
    expect(screen.getByText(/24 s/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '播放合成视频' }));
    expect(onOpen).toHaveBeenCalledWith(path, expect.objectContaining({ filePath: path }));
  });

  it.each(['markdown', 'html'])(
    'keeps a local video %s without a second player when a result card displays the file',
    (format) => {
      const path = 'D:/生成结果/clip.mp4';
      const sources = [path];
      function ExistingCard() {
        useRegisterRenderedMedia('job-1', sources);
        return <video aria-label='existing result' />;
      }
      const { container } = render(
        <RenderedMediaProvider>
          <ExistingCard />
          <MarkdownView onLocalFileLink={vi.fn()}>
            {format === 'html' ? `<video controls src="${path}"></video>` : `[打开视频](${path})`}
          </MarkdownView>
        </RenderedMediaProvider>
      );
      expect(container.querySelectorAll('video')).toHaveLength(1);
      expect(screen.getByRole('button', { name: format === 'html' ? 'clip.mp4' : '打开视频' })).toBeInTheDocument();
    }
  );

  it('bounds remote Markdown images and opens their original source for inspection', () => {
    const src = 'https://example.test/portrait.png';
    render(<MarkdownView>{`![portrait](${src})`}</MarkdownView>);
    const image = screen.getByAltText('portrait');
    expect(image).toHaveStyle({ maxHeight: 'min(420px, 52dvh)', width: 'auto', height: 'auto', objectFit: 'contain' });
    fireEvent.click(screen.getByRole('button', { name: /portrait/ }));
    expect(screen.getByRole('dialog')).toHaveAttribute('data-src', src);
  });

  it('renders local file links as app controls instead of browser anchors', async () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[report.xlsx](/C:/Users/Administrator/AppData/Roaming/AionUi/report.xlsx)'}
      </MarkdownView>
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'report.xlsx' }));
    expect(onLocalFileLink).toHaveBeenCalledWith(
      'C:/Users/Administrator/AppData/Roaming/AionUi/report.xlsx',
      expect.objectContaining({
        filePath: 'C:/Users/Administrator/AppData/Roaming/AionUi/report.xlsx',
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'preview.copyPath' }));
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith('C:/Users/Administrator/AppData/Roaming/AionUi/report.xlsx')
    );
  });

  it('renders line references as file chips and copies the full reference', () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[2026-06-19.log](C:/Users/Administrator/AppData/Roaming/AionUi/logs/2026-06-19.log:1421)'}
      </MarkdownView>
    );

    const fileButton = screen.getByRole('button', { name: /2026-06-19\.log\s+L1421/ });
    fireEvent.click(fileButton);

    expect(onLocalFileLink).toHaveBeenCalledWith(
      'C:/Users/Administrator/AppData/Roaming/AionUi/logs/2026-06-19.log',
      expect.objectContaining({
        filePath: 'C:/Users/Administrator/AppData/Roaming/AionUi/logs/2026-06-19.log',
        rawReference: 'C:/Users/Administrator/AppData/Roaming/AionUi/logs/2026-06-19.log:1421',
        line: 1421,
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyTextMock).toHaveBeenCalledWith('C:/Users/Administrator/AppData/Roaming/AionUi/logs/2026-06-19.log:1421');
  });

  it('renders line and column references as file chips and copies the full reference', () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[app.log](C:/Users/Administrator/AppData/Roaming/AionUi/logs/app.log:1421:7)'}
      </MarkdownView>
    );

    const fileButton = screen.getByRole('button', { name: /app\.log\s+L1421:7/ });
    fireEvent.click(fileButton);

    expect(onLocalFileLink).toHaveBeenCalledWith(
      'C:/Users/Administrator/AppData/Roaming/AionUi/logs/app.log',
      expect.objectContaining({
        filePath: 'C:/Users/Administrator/AppData/Roaming/AionUi/logs/app.log',
        rawReference: 'C:/Users/Administrator/AppData/Roaming/AionUi/logs/app.log:1421:7',
        line: 1421,
        column: 7,
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyTextMock).toHaveBeenCalledWith('C:/Users/Administrator/AppData/Roaming/AionUi/logs/app.log:1421:7');
  });

  it('renders hash range references as file chips and copies normalized local references', () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[user.js 1-260行](/Users/demo/project/user.js#L1-L260)'}
      </MarkdownView>
    );

    expect(screen.queryByRole('link', { name: /user\.js/ })).not.toBeInTheDocument();

    const fileButton = screen.getByRole('button', { name: /user\.js 1-260行\s+L1-L260/ });
    fireEvent.click(fileButton);

    expect(onLocalFileLink).toHaveBeenCalledWith(
      '/Users/demo/project/user.js',
      expect.objectContaining({
        filePath: '/Users/demo/project/user.js',
        rawReference: '/Users/demo/project/user.js#L1-L260',
        line: 1,
        endLine: 260,
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyTextMock).toHaveBeenCalledWith('/Users/demo/project/user.js#L1-L260');
  });

  it('does not render a no-op open button when no local file handler is provided', () => {
    render(<MarkdownView>{'[report.xlsx](/C:/Users/Administrator/AppData/Roaming/AionUi/report.xlsx)'}</MarkdownView>);

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'report.xlsx' })).not.toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'common.more' })).toBeInTheDocument();
  });

  it('keeps ordinary http links as browser anchors', () => {
    render(<MarkdownView>{'[docs](https://aionui.com/docs)'}</MarkdownView>);

    const link = screen.getByRole('link', { name: 'docs' });
    expect(link).toHaveAttribute('href', 'https://aionui.com/docs');
  });

  it('keeps http hash links as browser anchors', () => {
    render(<MarkdownView>{'[docs](https://aionui.com/docs#L10)'}</MarkdownView>);

    const link = screen.getByRole('link', { name: 'docs' });
    expect(link).toHaveAttribute('href', 'https://aionui.com/docs#L10');
  });

  it('adds empty alt text to external raw HTML images without alt text', () => {
    const { container } = render(
      <MarkdownView allowHtml>{'<img src="https://example.com/generated.png" />'}</MarkdownView>
    );

    const image = container.querySelector('img');
    expect(image).toHaveAttribute('src', 'https://example.com/generated.png');
    expect(image).toHaveAttribute('alt', '');
  });
});
