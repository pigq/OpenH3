/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AutoUpdateStatus,
  InstallerLastFailureMarker,
  UpdateDownloadProgressEvent,
  UpdateDownloadRequest,
} from '@/common/update/updateTypes';

const mocks = vi.hoisted(() => ({
  desktop: true,
  manualProgressHandler: null as ((evt: UpdateDownloadProgressEvent) => void) | null,
  autoStatusHandler: null as ((evt: AutoUpdateStatus) => void) | null,
  updateOpenHandler: null as ((evt: { source?: 'menu' | 'about' | 'tray' | 'startup' }) => void) | null,
  autoUpdateCheckMock: vi.fn(),
  autoUpdateRestoreDownloadedMock: vi.fn(),
  autoUpdateDownloadMock: vi.fn(),
  autoUpdateCancelDownloadMock: vi.fn(),
  autoUpdateQuitAndInstallMock: vi.fn(),
  consumeInstallerLastFailureMock: vi.fn(),
  updateCheckMock: vi.fn(),
  updateDownloadMock: vi.fn(),
  updateCancelDownloadMock: vi.fn(),
  openFeedbackMock: vi.fn(),
  shellOpenExternalMock: vi.fn(),
  shellOpenFileMock: vi.fn(),
  shellShowItemInFolderMock: vi.fn(),
}));

vi.mock('@/renderer/utils/platform', () => ({ isElectronDesktop: () => mocks.desktop }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

vi.mock('@/renderer/components/Markdown', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// Account routing and session state are covered separately from updater behavior.
vi.mock('@/renderer/components/layout/Sider/AccountMenu', () => ({ default: () => null }));

vi.mock('@/renderer/hooks/context/FeedbackContext', () => ({
  useFeedback: () => ({ openFeedback: mocks.openFeedbackMock }),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    autoUpdate: {
      check: { invoke: mocks.autoUpdateCheckMock },
      restoreDownloaded: { invoke: mocks.autoUpdateRestoreDownloadedMock },
      download: { invoke: mocks.autoUpdateDownloadMock },
      cancelDownload: { invoke: mocks.autoUpdateCancelDownloadMock },
      quitAndInstall: { invoke: mocks.autoUpdateQuitAndInstallMock },
      status: {
        on: vi.fn((handler: (evt: AutoUpdateStatus) => void) => {
          mocks.autoStatusHandler = handler;
          return vi.fn();
        }),
      },
    },
    update: {
      check: { invoke: mocks.updateCheckMock },
      consumeInstallerLastFailure: { invoke: mocks.consumeInstallerLastFailureMock },
      download: { invoke: mocks.updateDownloadMock },
      cancelDownload: { invoke: mocks.updateCancelDownloadMock },
      downloadProgress: {
        on: vi.fn((handler: (evt: UpdateDownloadProgressEvent) => void) => {
          mocks.manualProgressHandler = handler;
          return vi.fn();
        }),
      },
      open: {
        on: vi.fn((handler: (evt: { source?: 'menu' | 'about' | 'tray' | 'startup' }) => void) => {
          mocks.updateOpenHandler = handler;
          return vi.fn();
        }),
      },
    },
    shell: {
      openExternal: { invoke: mocks.shellOpenExternalMock },
      openFile: { invoke: mocks.shellOpenFileMock },
      showItemInFolder: { invoke: mocks.shellShowItemInFolderMock },
    },
  },
}));

import {
  getSidebarUpdateState,
  requestSidebarUpdateAction,
  setSidebarUpdateState,
} from '@/renderer/components/settings/updateReadyState';
import { initialUpdateNotificationState } from '@/renderer/components/settings/updateNotificationState';
import SiderFooter from '@/renderer/components/layout/Sider/SiderFooter';
import UpdateNotificationCard from '@/renderer/components/settings/UpdateNotificationCard';

describe('UpdateNotificationCard', () => {
  beforeEach(() => {
    mocks.desktop = true;
    vi.stubGlobal('__APP_VERSION__', '2.1.15');
    mocks.manualProgressHandler = null;
    mocks.autoStatusHandler = null;
    mocks.updateOpenHandler = null;
    mocks.autoUpdateCheckMock.mockResolvedValue({ success: true });
    mocks.autoUpdateRestoreDownloadedMock.mockResolvedValue({ success: true, data: { ready: false } });
    mocks.shellOpenExternalMock.mockResolvedValue(undefined);
    mocks.shellOpenFileMock.mockResolvedValue(undefined);
    mocks.autoUpdateDownloadMock.mockResolvedValue({ success: true });
    mocks.autoUpdateCancelDownloadMock.mockResolvedValue({ success: true });
    mocks.autoUpdateQuitAndInstallMock.mockResolvedValue(undefined);
    mocks.consumeInstallerLastFailureMock.mockResolvedValue({ success: true, data: null });
    mocks.updateCancelDownloadMock.mockResolvedValue({ success: true });
    mocks.updateCheckMock.mockResolvedValue({
      success: true,
      data: {
        currentVersion: '2.1.13',
        updateAvailable: true,
        latest: {
          tagName: 'v2.1.14',
          version: '2.1.14',
          name: 'v2.1.14',
          body: 'notes',
          htmlUrl: 'https://github.com/iOfficeAI/AionUi/releases/tag/v2.1.14',
          prerelease: false,
          draft: false,
          assets: [],
          recommendedAsset: {
            name: 'AionUi-2.1.14-mac-arm64.dmg',
            url: 'https://static.aionui.com/releases/2.1.14/AionUi-2.1.14-mac-arm64.dmg',
            fallbackUrl: 'https://github.com/iOfficeAI/AionUi/releases/download/v2.1.14/AionUi-2.1.14-mac-arm64.dmg',
            size: 123,
          },
        },
      },
    });
    mocks.updateDownloadMock.mockImplementation(async (request: UpdateDownloadRequest) => ({
      success: true,
      data: {
        downloadId: request.downloadId ?? 'manual-download',
        file_path: '/tmp/AionUi-2.1.14-mac-arm64.dmg',
      },
    }));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not mount updater IPC in WebUI', () => {
    mocks.desktop = false;
    render(<UpdateNotificationCard />);
    expect(mocks.autoUpdateRestoreDownloadedMock).not.toHaveBeenCalled();
    expect(mocks.autoStatusHandler).toBeNull();
  });

  it('tracks main-owned automatic downloads without a user download click or restart confirmation', async () => {
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        version: '3.0.7',
        progress: {
          bytesPerSecond: 100,
          percent: 42,
          transferred: 42,
          total: 100,
        },
      });
    });
    expect(getSidebarUpdateState()?.status).toBe('downloading');
    expect(getSidebarUpdateState()?.autoUpdateInfo?.version).toBe('3.0.7');
    expect(mocks.autoUpdateDownloadMock).not.toHaveBeenCalled();
    await act(async () => {
      mocks.autoStatusHandler?.({ status: 'downloaded', version: '3.0.8' });
    });
    expect(getSidebarUpdateState()?.status).toBe('downloaded');
    expect(screen.getByText('3.0.8')).toBeInTheDocument();
    expect(screen.queryByText('update.confirmInstall')).not.toBeInTheDocument();
    expect(screen.getByText('update.sidebarWaitingForIdle')).toBeInTheDocument();
    expect(mocks.autoUpdateQuitAndInstallMock).not.toHaveBeenCalled();
  });

  it('does not replay availability discovered during cached restore as a popup', async () => {
    let resolve!: (value: unknown) => void;
    mocks.autoUpdateRestoreDownloadedMock.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.autoStatusHandler?.({ status: 'available', version: '2.2.0' });
    });
    await act(async () => {
      resolve({ success: true, data: { ready: false } });
    });
    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
  });

  it('silently discovers updates and keeps the entry after dismissing details', async () => {
    render(
      <>
        <UpdateNotificationCard />
        <SiderFooter
          isMobile={false}
          isSettings={false}
          theme='light'
          siderTooltipProps={{}}
          onSettingsClick={() => {}}
          onThemeToggle={() => {}}
        />
      </>
    );
    expect(screen.queryByRole('button', { name: 'update.sidebarAvailable' })).not.toBeInTheDocument();
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
    expect(getSidebarUpdateState()?.status).toBe('available');
    fireEvent.click(screen.getByRole('button', { name: 'update.sidebarAvailable' }));
    await act(async () => {
      requestSidebarUpdateAction();
    });
    expect(mocks.updateDownloadMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('update-notification-card')).toBeInTheDocument();
    await act(async () => {
      mocks.manualProgressHandler?.({
        downloadId: mocks.updateDownloadMock.mock.calls[0][0].downloadId,
        status: 'completed',
        receivedBytes: 123,
        file_path: '/tmp/update.exe',
      });
    });
    expect(screen.queryByText('update.installWarning')).not.toBeInTheDocument();
    expect(screen.getByText('update.openInstaller')).toBeInTheDocument();
    fireEvent.click(screen.getByText('update.later'));
    expect(getSidebarUpdateState()?.status).toBe('downloaded');
    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
  });

  it('keeps a collapsed sidebar entry accessible and routes missing installers to Releases', async () => {
    const release = await mocks.updateCheckMock();
    release.data.latest.recommendedAsset = undefined;
    mocks.updateCheckMock.mockResolvedValue(release);
    render(
      <>
        <UpdateNotificationCard />
        <SiderFooter
          collapsed
          isMobile={false}
          isSettings={false}
          theme='dark'
          siderTooltipProps={{}}
          onSettingsClick={() => {}}
          onThemeToggle={() => {}}
        />
      </>
    );
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    const button = screen.getByRole('button', { name: 'update.sidebarAvailable' });
    expect(button).not.toHaveTextContent('update.manualInstall');
    fireEvent.click(button);
    expect(mocks.updateDownloadMock).not.toHaveBeenCalled();
    expect(mocks.shellOpenExternalMock).toHaveBeenCalledWith(release.data.latest.htmlUrl);
    expect(screen.getByText('update.goToRelease')).toBeInTheDocument();
  });

  it('recovers from rejected manual download and can retry', async () => {
    mocks.updateDownloadMock.mockRejectedValue(new Error('download offline'));
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    await act(async () => {
      requestSidebarUpdateAction();
    });
    expect(getSidebarUpdateState()?.status).toBe('error');
    expect(screen.getByText('Error: download offline')).toBeInTheDocument();
    await act(async () => {
      requestSidebarUpdateAction();
    });
    expect(getSidebarUpdateState()?.status).toBe('available');
  });

  it('does not check during a download or after unmount', async () => {
    const { unmount } = render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    await act(async () => {
      requestSidebarUpdateAction();
    });
    const checks = mocks.autoUpdateCheckMock.mock.calls.length;
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    expect(mocks.autoUpdateCheckMock).toHaveBeenCalledTimes(checks);
    unmount();
    expect(getSidebarUpdateState()).toBeNull();
  });

  it('ignores stale manual download responses after cancellation', async () => {
    let resolve!: (value: unknown) => void;
    mocks.updateDownloadMock.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    await act(async () => {
      requestSidebarUpdateAction();
    });
    fireEvent.click(screen.getByLabelText('update.cancel'));
    await act(async () => {
      resolve({ success: true, data: { downloadId: 'old', file_path: '/tmp/stale.exe' } });
    });
    expect(getSidebarUpdateState()?.downloadPath).toBe('');
    expect(getSidebarUpdateState()?.status).toBe('available');
    expect(mocks.updateCancelDownloadMock).toHaveBeenCalledWith({ downloadId: 'old' });
  });

  it('replays a deduplicated download completion that arrives before its response', async () => {
    let resolve!: (value: unknown) => void;
    mocks.updateDownloadMock.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    await act(async () => {
      requestSidebarUpdateAction();
    });
    await act(async () => {
      mocks.manualProgressHandler?.({
        downloadId: 'existing',
        status: 'completed',
        file_path: '/tmp/update.exe',
        receivedBytes: 123,
      });
      resolve({ success: true, data: { downloadId: 'existing', file_path: '/tmp/update.exe' } });
    });
    expect(getSidebarUpdateState()?.status).toBe('downloaded');
    expect(getSidebarUpdateState()?.downloadPath).toBe('/tmp/update.exe');
  });

  it('keeps latest-version results silent and honors a manual open during the same check', async () => {
    mocks.updateCheckMock.mockResolvedValue({
      success: true,
      data: { currentVersion: '2.1.15', updateAvailable: false, latest: null },
    });
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
    let resolve!: (value: unknown) => void;
    mocks.autoUpdateCheckMock.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'menu' });
    });
    await act(async () => {
      resolve({ success: true });
    });
    expect(screen.getByText('update.upToDateTitle')).toBeInTheDocument();
  });

  it('clears a withdrawn update after a successful silent check', async () => {
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    expect(getSidebarUpdateState()?.status).toBe('available');
    mocks.updateCheckMock.mockResolvedValue({
      success: true,
      data: { currentVersion: '2.1.15', updateAvailable: false, latest: null },
    });
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    expect(getSidebarUpdateState()?.status).toBe('upToDate');
    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
  });

  it('ignores a late background result after unmount', async () => {
    let resolve!: (value: unknown) => void;
    mocks.autoUpdateCheckMock.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    const { unmount } = render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    unmount();
    await act(async () => {
      resolve({ success: true });
    });
    expect(getSidebarUpdateState()).toBeNull();
  });

  it('deduplicates silent checks and ignores background errors', async () => {
    let resolve!: (value: unknown) => void;
    mocks.autoUpdateCheckMock.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'startup' });
      mocks.updateOpenHandler?.({ source: 'startup' });
    });
    expect(mocks.autoUpdateCheckMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      mocks.autoStatusHandler?.({ status: 'error', error: 'offline' });
    });
    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
    mocks.updateCheckMock.mockResolvedValue({ success: false, msg: 'offline' });
    await act(async () => {
      resolve({ success: false });
    });
    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
  });

  it('requests idle installation without a repeated confirmation and waits for main readiness', async () => {
    mocks.autoUpdateRestoreDownloadedMock.mockResolvedValue({ success: true, data: { ready: true, version: '2.2.0' } });
    render(<UpdateNotificationCard />);
    fireEvent.click(await screen.findByText('update.restartNow'));
    expect(mocks.autoUpdateQuitAndInstallMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('update.confirmInstall')).not.toBeInTheDocument();
    await waitFor(() => expect(getSidebarUpdateState()?.status).toBe('downloaded'));
  });

  it('renders a bottom-right notification card for auto-update availability without a dialog', async () => {
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
        releaseNotes: 'auto notes',
      });
    });

    const card = await screen.findByTestId('update-notification-card');
    expect(card).toHaveClass('fixed');
    // Inline-end anchoring: bottom-right in LTR, bottom-left under RTL (fa-IR).
    expect(card).toHaveClass('end-24px');
    expect(card).toHaveClass('bottom-24px');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(mocks.updateCheckMock).toHaveBeenCalled();
    });

    // Release notes moved to a centered modal opened via the Release Log link.
    expect(screen.queryByText('notes')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('update.releaseLog'));
    expect(await screen.findByText('notes')).toBeInTheDocument();
  });

  it('restores a cached completed auto-update on mount', async () => {
    mocks.autoUpdateRestoreDownloadedMock.mockResolvedValue({
      success: true,
      data: {
        ready: true,
        version: '2.1.14',
        filePath: '/cache/pending/AionUi-2.1.14-mac.zip',
      },
    });

    render(<UpdateNotificationCard />);

    expect(await screen.findByTestId('update-notification-card')).toBeInTheDocument();
    // Downloaded state shows the "download complete" label + restart button (no progress bar).
    expect(screen.getByText('update.sidebarWaitingForIdle')).toBeInTheDocument();
    expect(screen.getByText('update.restartNow')).toBeInTheDocument();
    expect(mocks.updateCheckMock).not.toHaveBeenCalled();

    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'menu' });
    });

    expect(screen.getByText('update.restartNow')).toBeInTheDocument();
    expect(mocks.autoUpdateCheckMock).not.toHaveBeenCalled();
    expect(mocks.updateCheckMock).not.toHaveBeenCalled();
  });

  it('keeps a restored auto-update ready when opened before effects flush', async () => {
    let resolveRestore!: (value: { success: boolean; data: { ready: boolean; version: string } }) => void;
    mocks.autoUpdateRestoreDownloadedMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRestore = resolve;
        })
    );

    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.updateOpenHandler).toBeTruthy();
    });

    await act(async () => {
      resolveRestore({
        success: true,
        data: {
          ready: true,
          version: '2.1.14',
        },
      });
      await Promise.resolve();
      mocks.updateOpenHandler?.({ source: 'menu' });
    });

    expect(await screen.findByText('update.restartNow')).toBeInTheDocument();
    expect(mocks.autoUpdateCheckMock).not.toHaveBeenCalled();
    expect(mocks.updateCheckMock).not.toHaveBeenCalled();
  });

  it('does not flash the initial available state while cached restore is pending', async () => {
    let resolveRestore!: (value: { success: boolean; data: { ready: boolean; version: string } }) => void;
    mocks.autoUpdateRestoreDownloadedMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRestore = resolve;
        })
    );

    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
        releaseNotes: 'auto notes',
      });
    });

    expect(screen.queryByTestId('update-notification-card')).not.toBeInTheDocument();
    expect(mocks.updateCheckMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveRestore({
        success: true,
        data: {
          ready: true,
          version: '2.1.14',
        },
      });
    });

    expect(await screen.findByText('update.sidebarWaitingForIdle')).toBeInTheDocument();
    expect(screen.getByText('update.restartNow')).toBeInTheDocument();
    expect(screen.queryByText('update.downloadButton')).not.toBeInTheDocument();
  });

  it('switches from indeterminate to measured progress without inventing a total, speed or percentage', async () => {
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        version: '3.1.9',
        progress: { bytesPerSecond: 0, percent: 0, transferred: 0, total: 0 },
      });
    });
    const meter = screen.getByRole('progressbar', { name: 'update.downloadingTitle' });
    expect(meter).not.toHaveAttribute('aria-valuenow');
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.queryByText('0 B/s')).not.toBeInTheDocument();
    expect(screen.queryByText('update.availableTitle')).not.toBeInTheDocument();

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        progress: { bytesPerSecond: 524288, percent: 0, transferred: 1048576, total: 0 },
      });
    });
    expect(screen.getByText('1 MB')).toBeInTheDocument();
    expect(screen.getByText('512 KB/s')).toBeInTheDocument();
    expect(meter).not.toHaveAttribute('aria-valuenow');
    fireEvent.click(screen.getByRole('button', { name: 'update.minimize' }));
    expect(screen.getByTestId('update-notification-mini-progress')).not.toHaveTextContent('0%');
    fireEvent.click(screen.getByRole('button', { name: 'update.restoreUpdateNotification' }));

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        progress: { bytesPerSecond: 1048576, percent: 50, transferred: 2097152, total: 4194304 },
      });
    });
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    expect(screen.getByText('2 MB / 4 MB')).toBeInTheDocument();
    expect(screen.getAllByText('50%')).toHaveLength(1);
    expect(mocks.autoUpdateDownloadMock).not.toHaveBeenCalled();
  });

  it('replaces a minimized download with an unambiguous non-interactive handoff', async () => {
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.autoStatusHandler?.({ status: 'downloading', version: '3.1.9' });
    });
    fireEvent.click(screen.getByRole('button', { name: 'update.minimize' }));
    await act(async () => {
      mocks.autoStatusHandler?.({ status: 'downloaded', version: '3.1.9' });
    });
    expect(screen.getByTestId('update-notification-mini-progress')).toHaveAttribute('data-mini-status', 'downloaded');
    await act(async () => {
      mocks.autoStatusHandler?.({ status: 'preparing-install', version: '3.1.9' });
    });
    expect(screen.getByRole('status')).toHaveTextContent('update.installWarning');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText('update.sidebarWaitingForIdle')).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(mocks.autoUpdateQuitAndInstallMock).not.toHaveBeenCalled();
  });

  it('keeps the download progress bar stable when update entry points are opened again', async () => {
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
      expect(mocks.updateOpenHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
        releaseNotes: 'auto notes',
      });
    });

    fireEvent.click(await screen.findByText('update.downloadButton'));

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        progress: {
          bytesPerSecond: 524288,
          percent: 42,
          transferred: 1048576,
          total: 4194304,
        },
      });
    });

    const progressBar = await screen.findByRole('progressbar');
    expect(progressBar).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByText('42%')).toBeInTheDocument();
    // Trailing zeros are no longer forced: formatByteSize uses maximumFractionDigits.
    expect(screen.getByText('1 MB / 4 MB')).toBeInTheDocument();
    expect(screen.getByText('512 KB/s')).toBeInTheDocument();

    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'menu' });
    });

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByText('42%')).toBeInTheDocument();
    expect(mocks.autoUpdateCheckMock).not.toHaveBeenCalled();
  });

  it('renders the initial available state without a top-right close button or manual install action', async () => {
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
        releaseNotes: 'auto notes',
      });
    });

    const card = await screen.findByTestId('update-notification-card');
    expect(card).toHaveTextContent('2.1.13');
    expect(card).toHaveTextContent('2.1.14');
    expect(screen.queryByLabelText('common.close')).not.toBeInTheDocument();
    expect(screen.queryByText('update.manualInstall')).not.toBeInTheDocument();
    expect(screen.getByText('update.later')).toBeInTheDocument();
    expect(screen.getByText('update.downloadButton')).toBeInTheDocument();
  });

  it('shows release-note loading and failure states instead of empty notes', async () => {
    mocks.updateCheckMock.mockImplementation(() => new Promise(() => undefined));
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
      });
    });

    fireEvent.click(await screen.findByText('update.releaseLog'));
    expect(await screen.findByText('update.releaseNotesLoading')).toBeInTheDocument();

    cleanup();
    mocks.updateCheckMock.mockRejectedValue(new Error('network failed'));
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
      });
    });

    fireEvent.click(await screen.findByText('update.releaseLog'));
    expect(await screen.findByText('update.releaseNotesFailed')).toBeInTheDocument();
    expect(screen.getByText('update.viewRelease')).toBeInTheDocument();
  });

  it('keeps forced automatic updates running when their progress is minimized', async () => {
    render(<UpdateNotificationCard />);
    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        version: '3.0.7',
        progress: {
          bytesPerSecond: 100,
          percent: 18,
          transferred: 18,
          total: 100,
        },
      });
    });
    expect(screen.queryByRole('button', { name: 'update.cancel' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'update.minimize' }));
    expect(mocks.autoUpdateCancelDownloadMock).not.toHaveBeenCalled();
    expect(getSidebarUpdateState()?.status).toBe('downloading');
  });

  it('minimizes an active download without cancelling and restores its progress', async () => {
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
        releaseNotes: 'auto notes',
      });
    });

    fireEvent.click(await screen.findByText('update.downloadButton'));

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        progress: {
          bytesPerSecond: 1048576,
          percent: 18,
          transferred: 1048576,
          total: 4194304,
        },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'update.minimize' }));

    const miniProgress = await screen.findByTestId('update-notification-mini-progress');
    expect(miniProgress).toHaveTextContent('18%');
    expect(mocks.autoUpdateCancelDownloadMock).not.toHaveBeenCalled();

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        progress: {
          bytesPerSecond: 2097152,
          percent: 42,
          transferred: 2097152,
          total: 4194304,
        },
      });
    });

    expect(miniProgress).toHaveTextContent('42%');

    fireEvent.click(miniProgress);

    expect(await screen.findByTestId('update-notification-card')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
  });

  it('explains the restart before handing a downloaded update to the installer', async () => {
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
        releaseNotes: 'auto notes',
      });
    });

    fireEvent.click(await screen.findByText('update.downloadButton'));

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        progress: {
          bytesPerSecond: 1048576,
          percent: 64,
          transferred: 1048576,
          total: 4194304,
        },
      });
      mocks.autoStatusHandler?.({
        status: 'downloaded',
        version: '2.1.14',
      });
    });

    expect(await screen.findByText('update.sidebarWaitingForIdle')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('update.downloadCompleteTitle')).toBeInTheDocument();
    expect(screen.getByText('update.installWarning')).toBeInTheDocument();
    expect(screen.getByText('update.minimize')).toBeInTheDocument();
    expect(screen.getByText('update.restartNow')).toBeInTheDocument();
    fireEvent.click(screen.getByText('update.minimize'));
    expect(screen.getByTestId('update-notification-mini-progress')).toHaveAttribute('data-mini-status', 'downloaded');
    fireEvent.click(screen.getByRole('button', { name: 'update.restoreUpdateNotification' }));
    expect(screen.getByText('update.installWarning')).toBeInTheDocument();
  });

  it('shows preparing install loading state after restart is clicked and hides later action', async () => {
    let resolveInstall!: () => void;
    mocks.autoUpdateQuitAndInstallMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveInstall = resolve;
        })
    );

    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.autoStatusHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'available',
        version: '2.1.14',
        currentVersion: '2.1.13',
        releaseNotes: 'auto notes',
      });
    });

    fireEvent.click(await screen.findByText('update.downloadButton'));

    await act(async () => {
      mocks.autoStatusHandler?.({
        status: 'downloading',
        progress: {
          bytesPerSecond: 1048576,
          percent: 100,
          transferred: 4194304,
          total: 4194304,
        },
      });
      mocks.autoStatusHandler?.({
        status: 'downloaded',
        version: '2.1.14',
      });
    });

    fireEvent.click(await screen.findByText('update.restartNow'));
    await act(async () => {
      mocks.autoStatusHandler?.({ status: 'preparing-install', version: '2.1.15' });
    });

    expect(await screen.findByRole('status')).toHaveTextContent('update.installWarning');
    expect(screen.getByRole('status')).toHaveTextContent('2.1.15');
    expect(screen.queryByText('update.downloadCompleteTitle')).not.toBeInTheDocument();
    expect(screen.queryByText('update.modalTitle')).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByText('update.later')).not.toBeInTheDocument();
    expect(mocks.autoUpdateQuitAndInstallMock).toHaveBeenCalledTimes(1);

    expect(screen.getByText('update.preparingInstall')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    act(() => requestSidebarUpdateAction());
    expect(mocks.autoUpdateQuitAndInstallMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveInstall();
    });
  });

  it('does not render a close button in the error state', async () => {
    mocks.updateCheckMock.mockRejectedValue(new Error('network failed'));
    render(<UpdateNotificationCard />);

    await waitFor(() => {
      expect(mocks.updateOpenHandler).toBeTruthy();
    });

    await act(async () => {
      mocks.updateOpenHandler?.({ source: 'menu' });
    });

    expect(await screen.findByText('network failed')).toBeInTheDocument();
    expect(screen.queryByLabelText('common.close')).not.toBeInTheDocument();
  });

  it('shows consumed silent installer failure marker with retry, log, and feedback actions', async () => {
    const marker: InstallerLastFailureMarker = {
      schemaVersion: 1,
      kind: 'app-cannot-be-closed',
      phase: 'customCheckAppRunning',
      silent: true,
      updated: true,
      retryCount: 3,
      instDir: 'D:\\AionUi',
      logPath: 'C:\\Users\\me\\AppData\\Local\\Temp\\aionui-installer-2.1.27-20260702-151830-ab12cd34ef56.log',
      at: '2026-07-01T00:00:00.000Z',
    };
    mocks.consumeInstallerLastFailureMock.mockResolvedValue({ success: true, data: marker });

    render(<UpdateNotificationCard />);

    expect(await screen.findByText('update.installerLastFailure.title')).toBeInTheDocument();
    expect(screen.getByText('update.installerLastFailure.description')).toBeInTheDocument();
    expect(screen.getByText('update.installerLastFailure.retryUpdate')).toBeInTheDocument();
    expect(screen.getByText('update.installerLastFailure.viewLog')).toBeInTheDocument();
    expect(screen.getByText('settings.oneClickFeedback')).toBeInTheDocument();

    fireEvent.click(screen.getByText('update.installerLastFailure.viewLog'));
    await waitFor(() => {
      expect(mocks.shellShowItemInFolderMock).toHaveBeenCalledWith(marker.logPath);
    });

    fireEvent.click(screen.getByText('settings.oneClickFeedback'));
    await waitFor(() => {
      expect(mocks.openFeedbackMock).toHaveBeenCalledWith({
        module: 'installer-update',
        autoScreenshot: true,
        tags: {
          kind: 'app-cannot-be-closed',
          message: 'installer-last-failure',
        },
        extra: {
          installerLastFailure: marker,
        },
      });
    });

    fireEvent.click(screen.getByText('update.installerLastFailure.retryUpdate'));
    await waitFor(() => {
      expect(mocks.autoUpdateCheckMock).toHaveBeenCalled();
    });
  });
});

describe('sidebar update icon', () => {
  beforeEach(() => {
    mocks.desktop = true;
    setSidebarUpdateState({
      ...initialUpdateNotificationState,
      status: 'available',
      autoUpdateAvailable: true,
      autoUpdateInfo: { version: '3.0.7' },
    });
  });
  afterEach(() => {
    cleanup();
    setSidebarUpdateState(null);
  });

  it.each(['light', 'dark'])('renders a prominent icon without visible label in the %s theme', (theme) => {
    render(
      <SiderFooter
        isMobile={false}
        isSettings={false}
        theme={theme}
        siderTooltipProps={{}}
        onSettingsClick={vi.fn()}
        onThemeToggle={vi.fn()}
      />
    );
    const button = screen.getByRole('button', { name: 'update.sidebarAvailable' });
    expect(button.textContent).toBe('');
    expect(button).toHaveClass('sider-update-button');
    expect(button).toHaveAttribute('data-update-status', 'available');
  });

  it('shows the availability tooltip on keyboard focus even when other sidebar tooltips are disabled', async () => {
    render(
      <SiderFooter
        collapsed
        isMobile={false}
        isSettings={false}
        theme='dark'
        siderTooltipProps={{ disabled: true, popupVisible: false, trigger: [] }}
        onSettingsClick={vi.fn()}
        onThemeToggle={vi.fn()}
      />
    );
    const button = screen.getByRole('button', { name: 'update.sidebarAvailable' });
    fireEvent.focus(button);
    expect(await screen.findByText('update.sidebarAvailable')).toBeInTheDocument();
    expect(button).toHaveAttribute('type', 'button');
  });

  it('keeps downloading and waiting states accessible without adding text to the button', () => {
    render(
      <SiderFooter
        isMobile={false}
        isSettings={false}
        theme='light'
        siderTooltipProps={{}}
        onSettingsClick={vi.fn()}
        onThemeToggle={vi.fn()}
      />
    );
    act(() =>
      setSidebarUpdateState({
        ...initialUpdateNotificationState,
        status: 'downloaded',
        autoUpdateAvailable: true,
        autoUpdateInfo: { version: '3.0.7' },
      })
    );
    const button = screen.getByRole('button', { name: 'update.restartNow' });
    expect(button.textContent).toBe('');
  });

  it('does not offer app updates in WebUI', () => {
    mocks.desktop = false;
    render(
      <SiderFooter
        isMobile={false}
        isSettings={false}
        theme='light'
        siderTooltipProps={{}}
        onSettingsClick={vi.fn()}
        onThemeToggle={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: 'update.sidebarAvailable' })).not.toBeInTheDocument();
  });
});
