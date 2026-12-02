/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'path';
import fs, { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import { createRequire } from 'node:module';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const autoUpdaterMock = vi.hoisted(() => ({
  logger: null as unknown,
  autoDownload: true,
  autoInstallOnAppQuit: false,
  forceDevUpdateConfig: false,
  allowPrerelease: false,
  allowDowngrade: false,
  channel: undefined as string | undefined,
  currentVersion: { version: '2.1.13' },
  setFeedURL: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  getOrCreateDownloadHelper: vi.fn(),
  quitAndInstall: vi.fn(),
  checkForUpdatesAndNotify: vi.fn(),
}));

const diagnosticsMock = vi.hoisted(() => ({
  recordAutoUpdateNativeInstallError: vi.fn(),
  recordAutoUpdateNativeInstallReady: vi.fn(),
  recordAutoUpdateNativeInstallTimeout: vi.fn(),
  recordAutoUpdateQuitAndInstall: vi.fn(),
  recordAutoUpdateStatus: vi.fn(),
}));

vi.mock('@/process/services/autoUpdateDiagnostics', () => diagnosticsMock);

const nativeAutoUpdaterMock = vi.hoisted(() => ({
  on: vi.fn(),
  removeListener: vi.fn(),
  checkForUpdates: vi.fn(),
}));

const appMock = vi.hoisted(() => ({
  isPackaged: false,
  getVersion: vi.fn(() => '2.1.13'),
  getPath: vi.fn<(name: string) => string>(),
  exit: vi.fn(),
}));

const shellMock = vi.hoisted(() => ({ openPath: vi.fn() }));

vi.mock('electron-updater', () => ({
  autoUpdater: autoUpdaterMock,
}));

vi.mock('electron', () => ({
  app: appMock,
  autoUpdater: nativeAutoUpdaterMock,
  shell: shellMock,
}));

vi.mock('@/process/services/i18n', () => ({
  default: {
    t: (key: string) => key,
  },
  i18nReady: Promise.resolve(),
}));

vi.mock('electron-log', () => ({
  default: {
    transports: { file: { level: 'info' } },
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

const setPlatform = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform,
  });
};

describe('AutoUpdaterService', () => {
  const originalPlatform = process.platform;
  let testTempRoot: string | undefined;

  beforeEach(() => {
    testTempRoot = undefined;
    testTempRoot = mkdtempSync(path.join(os.tmpdir(), 'openh3-updater-test-'));
    vi.resetModules();
    vi.clearAllMocks();
    autoUpdaterMock.checkForUpdates.mockReset();
    autoUpdaterMock.downloadUpdate.mockReset();
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
    setPlatform(originalPlatform);
    autoUpdaterMock.logger = null;
    autoUpdaterMock.autoDownload = true;
    autoUpdaterMock.autoInstallOnAppQuit = false;
    autoUpdaterMock.forceDevUpdateConfig = false;
    autoUpdaterMock.allowPrerelease = false;
    autoUpdaterMock.allowDowngrade = false;
    autoUpdaterMock.channel = undefined;
    appMock.getPath.mockReturnValue(testTempRoot);
    delete (autoUpdaterMock as { updateInfoAndProvider?: unknown }).updateInfoAndProvider;
    delete (autoUpdaterMock as { app?: unknown }).app;
    delete (autoUpdaterMock as { spawnLog?: unknown }).spawnLog;
    delete (autoUpdaterMock as { quitAndInstallCalled?: unknown }).quitAndInstallCalled;
    appMock.isPackaged = false;
    delete process.env.AIONUI_FORCE_DEV_AUTO_UPDATE;
    delete process.env.AIONUI_DEBUG_AUTO_UPDATE_CURRENT_VERSION;
    nativeAutoUpdaterMock.on.mockReset();
    nativeAutoUpdaterMock.removeListener.mockReset();
    nativeAutoUpdaterMock.checkForUpdates.mockReset();
    shellMock.openPath.mockReset();
    Object.defineProperty(autoUpdaterMock, 'currentVersion', {
      configurable: true,
      value: { version: '2.1.13' },
    });
  });

  afterEach(() => {
    const ownedRoot = testTempRoot;
    testTempRoot = undefined;
    try {
      if (ownedRoot) rmSync(ownedRoot, { recursive: true, force: true });
    } finally {
      vi.restoreAllMocks();
      vi.clearAllTimers();
      vi.useRealTimers();
      setPlatform(originalPlatform);
    }
  });

  it('automatically downloads a newer stable release without renderer interaction', async () => {
    appMock.isPackaged = true;
    autoUpdaterMock.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version: '2.2.0', files: [], releaseDate: '' },
    });
    autoUpdaterMock.downloadUpdate.mockResolvedValue([]);
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    await autoUpdaterService.runAutomaticUpdateCheck();
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(['win32', 'darwin'] as const)('waits for an idle lease on %s before installing', async (platform) => {
    setPlatform(platform);
    vi.useFakeTimers();
    appMock.isPackaged = true;
    const release = vi.fn();
    const guard = vi.fn().mockResolvedValue(null);
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(guard);
    autoUpdaterService.triggerEventForTest('update-downloaded', { version: '2.2.0' });
    if (platform === 'darwin') {
      await vi.advanceTimersByTimeAsync(5000);
      expect(guard).not.toHaveBeenCalled();
      getNativeUpdateDownloadedHandler()();
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    guard.mockRejectedValueOnce(new Error('activity service unavailable'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    guard.mockResolvedValue({ release });
    await vi.advanceTimersByTimeAsync(5000);
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('fails closed without a guard even for an explicit install request', async () => {
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    await expect(autoUpdaterService.quitAndInstall()).rejects.toThrow('UPDATE_ACTIVITY_GUARD_UNAVAILABLE');
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
  });

  it('does not treat an available release as an already downloaded installer', async () => {
    vi.useFakeTimers();
    appMock.isPackaged = true;
    const guard = vi.fn().mockResolvedValue({ release: vi.fn() });
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.triggerEventForTest('update-available', { version: '2.2.0' });
    autoUpdaterService.setInstallGuard(guard);
    await vi.advanceTimersByTimeAsync(5000);
    expect(guard).not.toHaveBeenCalled();
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each(['2.1.13', '2.1.12', '2.2.0-beta.1', 'invalid'])('does not automatically download %s', async (version) => {
    appMock.isPackaged = true;
    autoUpdaterMock.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version, files: [], releaseDate: '' },
    });
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    await autoUpdaterService.runAutomaticUpdateCheck();
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled();
  });

  it('releases the idle lease on failed cleanup and does not retry a failed version automatically', async () => {
    setPlatform('darwin');
    vi.useFakeTimers();
    appMock.isPackaged = true;
    const release = vi.fn();
    const guard = vi.fn().mockResolvedValue({ release });
    const cleanup = vi.fn().mockRejectedValue(new Error('backend did not stop'));
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(guard);
    autoUpdaterService.setBeforeQuitAndInstall(cleanup);
    autoUpdaterService.triggerEventForTest('update-downloaded', { version: '2.2.0' });
    getNativeUpdateDownloadedHandler()();
    await vi.advanceTimersByTimeAsync(5000);
    expect(release).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);
    autoUpdaterService.triggerEventForTest('update-downloaded', { version: '2.2.0' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(cleanup).toHaveBeenCalledTimes(1);
    vi.resetModules();
    nativeAutoUpdaterMock.on.mockClear();
    const { autoUpdaterService: restarted } = await import('@/process/services/autoUpdaterService');
    restarted.initialize();
    restarted.setInstallGuard(guard);
    restarted.setBeforeQuitAndInstall(cleanup);
    restarted.triggerEventForTest('update-downloaded', { version: '2.2.0' });
    getNativeUpdateDownloadedHandler()();
    await vi.advanceTimersByTimeAsync(5000);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('bounds automatic native-staging failures instead of retrying every idle poll', async () => {
    vi.useFakeTimers();
    setPlatform('darwin');
    appMock.isPackaged = true;
    nativeAutoUpdaterMock.checkForUpdates.mockImplementation(() => {
      throw new Error('staging failed');
    });
    const guard = vi.fn().mockResolvedValue({ release: vi.fn() });
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(guard);
    autoUpdaterService.triggerEventForTest('update-downloaded', { version: '2.2.0' });
    await vi.advanceTimersByTimeAsync(130_000);
    expect(nativeAutoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(guard).not.toHaveBeenCalled();
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
  });

  it('does not use the stable CDN updater when prerelease manual mode is enabled', async () => {
    autoUpdaterMock.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: {
        version: '2.1.14',
        files: [{ url: 'AionUi-2.1.14-mac-arm64.dmg', sha512: 'sha512-value' }],
        path: 'AionUi-2.1.14-mac-arm64.dmg',
        sha512: 'sha512-value',
        releaseDate: '2026-06-08T00:00:00.000Z',
      },
    });

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.setAllowPrerelease(true);

    const result = await autoUpdaterService.checkForUpdates();

    expect(result).toEqual({ success: true });
    expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();
  });

  it('ignores a feed version that is not newer than the installed build', async () => {
    appMock.getVersion.mockReturnValue('2.1.54');
    autoUpdaterMock.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: {
        version: '2.1.53',
        files: [{ url: 'AionUi-2.1.53-mac-arm64.dmg', sha512: 'sha512-value' }],
        path: 'AionUi-2.1.53-mac-arm64.dmg',
        sha512: 'sha512-value',
        releaseDate: '2026-06-08T00:00:00.000Z',
      },
    });

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    const result = await autoUpdaterService.checkForUpdates();

    expect(result).toEqual({ success: true });
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('reports a feed version that is strictly newer than the installed build', async () => {
    appMock.getVersion.mockReturnValue('2.1.13');
    const updateInfo = {
      version: '2.1.14',
      files: [{ url: 'AionUi-2.1.14-mac-arm64.dmg', sha512: 'sha512-value' }],
      path: 'AionUi-2.1.14-mac-arm64.dmg',
      sha512: 'sha512-value',
      releaseDate: '2026-06-08T00:00:00.000Z',
    };
    autoUpdaterMock.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo });

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    const result = await autoUpdaterService.checkForUpdates();

    expect(result).toEqual({ success: true, updateInfo });
  });

  it('checks OSS first and falls back to GitHub when the OSS check fails', async () => {
    const updateInfo = {
      version: '2.1.14',
      files: [{ url: 'OpenH3-2.1.14-mac-arm64.dmg', sha512: 'stable-hash' }],
      path: 'OpenH3-2.1.14-mac-arm64.dmg',
      sha512: 'stable-hash',
      releaseDate: '2026-06-08T00:00:00.000Z',
    };
    autoUpdaterMock.checkForUpdates
      .mockRejectedValueOnce(new Error('OSS unavailable'))
      .mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo });
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterMock.setFeedURL.mockClear();

    const result = await autoUpdaterService.checkForUpdates();

    expect(result).toEqual({ success: true, updateInfo });
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(autoUpdaterMock.setFeedURL.mock.calls.map(([feed]) => (feed as { provider: string }).provider)).toEqual([
      'custom',
      'github',
    ]);
  });

  it('does not check GitHub when OSS confirms the app is up to date', async () => {
    autoUpdaterMock.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: false,
      updateInfo: { version: '2.1.13', files: [], releaseDate: '' },
    });
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterMock.setFeedURL.mockClear();

    await expect(autoUpdaterService.checkForUpdates()).resolves.toEqual({ success: true });

    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.setFeedURL).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.setFeedURL.mock.calls[0]?.[0]).toMatchObject({ provider: 'custom' });
  });

  it('shares simultaneous stable checks so the feed cannot change mid-request', async () => {
    let resolveCheck!: (value: unknown) => void;
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(() => new Promise((resolve) => (resolveCheck = resolve)));
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();

    const first = autoUpdaterService.checkForUpdates();
    const second = autoUpdaterService.checkForUpdates();
    await Promise.resolve();
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
    resolveCheck({ isUpdateAvailable: false, updateInfo: { version: '2.1.13', files: [], releaseDate: '' } });

    await expect(Promise.all([first, second])).resolves.toEqual([{ success: true }, { success: true }]);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('rechecks GitHub after an OSS download failure only for the same version and SHA-512', async () => {
    const ossInfo = {
      version: '2.1.14',
      files: [{ url: 'OpenH3-2.1.14-mac-arm64.dmg', sha512: 'same-hash' }],
      path: 'OpenH3-2.1.14-mac-arm64.dmg',
      sha512: 'same-hash',
      releaseDate: '',
    };
    const githubInfo = structuredClone(ossInfo);
    autoUpdaterMock.checkForUpdates
      .mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: ossInfo })
      .mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: githubInfo });
    autoUpdaterMock.downloadUpdate.mockRejectedValueOnce(new Error('OSS download failed')).mockResolvedValueOnce([]);
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterMock.setFeedURL.mockClear();

    await autoUpdaterService.checkForUpdates();
    const result = await autoUpdaterService.downloadUpdate();

    expect(result).toEqual({ success: true });
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(autoUpdaterMock.setFeedURL.mock.calls.map(([feed]) => (feed as { provider: string }).provider)).toEqual([
      'custom',
      'github',
    ]);
  });

  it('refuses GitHub download fallback when the same version has a different SHA-512', async () => {
    const ossInfo = {
      version: '2.1.14',
      files: [{ url: 'OpenH3-2.1.14-mac-arm64.dmg', sha512: 'oss-hash' }],
      path: 'OpenH3-2.1.14-mac-arm64.dmg',
      sha512: 'oss-hash',
      releaseDate: '',
    };
    const githubInfo = {
      ...ossInfo,
      files: [{ url: 'OpenH3-2.1.14-mac-arm64.dmg', sha512: 'different-hash' }],
      sha512: 'different-hash',
    };
    autoUpdaterMock.checkForUpdates
      .mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: ossInfo })
      .mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: githubInfo });
    autoUpdaterMock.downloadUpdate.mockRejectedValueOnce(new Error('OSS download failed'));
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();

    await autoUpdaterService.checkForUpdates();
    const result = await autoUpdaterService.downloadUpdate();

    expect(result.success).toBe(false);
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('keeps cancelled OSS downloads from triggering a GitHub replay', async () => {
    const updateInfo = {
      version: '2.1.14',
      files: [{ url: 'OpenH3-2.1.14-mac-arm64.dmg', sha512: 'stable-hash' }],
      path: 'OpenH3-2.1.14-mac-arm64.dmg',
      sha512: 'stable-hash',
      releaseDate: '',
    };
    autoUpdaterMock.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo });
    autoUpdaterMock.downloadUpdate.mockRejectedValueOnce(new Error('cancelled'));
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();

    await autoUpdaterService.checkForUpdates();
    await autoUpdaterService.downloadUpdate();

    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('restores the OSS provider cache after rejecting a different GitHub release', async () => {
    const ossInfo = {
      version: '2.1.14',
      files: [{ url: 'OpenH3-2.1.14-win-x64.exe', sha512: 'oss-hash' }],
      releaseDate: '',
    };
    const githubInfo = { ...ossInfo, version: '2.1.15' };
    const cache = autoUpdaterMock as typeof autoUpdaterMock & { updateInfoAndProvider?: unknown };
    const ossCache = { info: ossInfo, provider: { source: 'oss' } };
    autoUpdaterMock.checkForUpdates
      .mockImplementationOnce(async () => {
        cache.updateInfoAndProvider = ossCache;
        return { isUpdateAvailable: true, updateInfo: ossInfo };
      })
      .mockImplementationOnce(async () => {
        cache.updateInfoAndProvider = { info: githubInfo, provider: { source: 'github' } };
        return { isUpdateAvailable: true, updateInfo: githubInfo };
      });
    autoUpdaterMock.downloadUpdate.mockRejectedValueOnce(new Error('OSS download failed'));
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();

    await autoUpdaterService.checkForUpdates();
    expect((await autoUpdaterService.downloadUpdate()).success).toBe(false);
    expect(cache.updateInfoAndProvider).toBe(ossCache);
  });

  it('waits for an active check before starting a download', async () => {
    let finishCheck!: (result: unknown) => void;
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = resolve;
        })
    );
    autoUpdaterMock.downloadUpdate.mockResolvedValueOnce([]);
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    const checking = autoUpdaterService.checkForUpdates();
    const downloading = autoUpdaterService.downloadUpdate();
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled();
    finishCheck({
      isUpdateAvailable: true,
      updateInfo: {
        version: '2.1.14',
        files: [{ url: 'OpenH3.exe', sha512: 'same-hash' }],
        releaseDate: '',
      },
    });
    await checking;
    await expect(downloading).resolves.toEqual({ success: true });
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not replay or advertise an unchecked version after cancellation during fallback', async () => {
    const updateInfo = {
      version: '2.1.14',
      files: [{ url: 'OpenH3.exe', sha512: 'same-hash' }],
      releaseDate: '',
    };
    let finishFallback!: () => void;
    autoUpdaterMock.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo });
    autoUpdaterMock.downloadUpdate.mockRejectedValueOnce(new Error('OSS disconnected'));
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    const broadcast = vi.fn();
    autoUpdaterService.initialize(broadcast);
    await autoUpdaterService.checkForUpdates();
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFallback = () => {
            autoUpdaterService.triggerEventForTest('update-available', updateInfo);
            resolve({ isUpdateAvailable: true, updateInfo });
          };
        })
    );
    const downloading = autoUpdaterService.downloadUpdate();
    await vi.waitFor(() => expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2));
    await autoUpdaterService.cancelDownload();
    broadcast.mockClear();
    finishFallback();
    await downloading;
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'available' }));
  });

  it('configures electron-updater to check stable metadata from OSS', async () => {
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.resetForTest();

    expect(autoUpdaterMock.setFeedURL).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'custom',
        url: 'https://openh3-download.bohuauhd.top/updates/stable/',
      })
    );
  });

  it('enables forced updater checks in unpacked dev builds when requested', async () => {
    process.env.AIONUI_FORCE_DEV_AUTO_UPDATE = '1';

    await import('@/process/services/autoUpdaterService');

    expect(autoUpdaterMock.forceDevUpdateConfig).toBe(true);
  });

  it('overrides the updater current version only for forced unpacked dev checks', async () => {
    process.env.AIONUI_FORCE_DEV_AUTO_UPDATE = '1';
    process.env.AIONUI_DEBUG_AUTO_UPDATE_CURRENT_VERSION = '2.1.12';

    await import('@/process/services/autoUpdaterService');

    expect(autoUpdaterMock.currentVersion.version).toBe('2.1.12');
  });

  it('ignores forced updater debug env in packaged builds', async () => {
    appMock.isPackaged = true;
    process.env.AIONUI_FORCE_DEV_AUTO_UPDATE = '1';
    process.env.AIONUI_DEBUG_AUTO_UPDATE_CURRENT_VERSION = '2.1.12';

    await import('@/process/services/autoUpdaterService');

    expect(autoUpdaterMock.forceDevUpdateConfig).toBe(false);
    expect(autoUpdaterMock.currentVersion.version).toBe('2.1.13');
  });

  const getErrorHandler = (): ((error: Error) => void) => {
    const entry = autoUpdaterMock.on.mock.calls.find(([event]) => event === 'error');
    if (!entry) throw new Error('error handler not registered');
    return entry[1] as (error: Error) => void;
  };

  const getActiveErrorHandlers = (): Array<(error: unknown) => void> =>
    autoUpdaterMock.on.mock.calls
      .filter(
        ([event, handler]) =>
          event === 'error' &&
          !autoUpdaterMock.removeListener.mock.calls.some(
            ([removedEvent, removedHandler]) => removedEvent === event && removedHandler === handler
          )
      )
      .map(([, handler]) => handler as (error: unknown) => void);

  const expectHandoffErrorHandlerRemoved = (): void => {
    const handlers = autoUpdaterMock.on.mock.calls.filter(([event]) => event === 'error');
    expect(handlers).toHaveLength(2);
    expect(autoUpdaterMock.removeListener).toHaveBeenCalledWith('error', handlers[1][1]);
    expect(autoUpdaterMock.removeListener).not.toHaveBeenCalledWith('error', handlers[0][1]);
    expect(getActiveErrorHandlers()).toEqual([getErrorHandler()]);
  };

  it.each(['win32', 'linux', 'darwin'] as const)(
    'recovers the retained idle lease after an asynchronous %s handoff error and permits explicit retry',
    async (platform) => {
      setPlatform(platform);
      vi.useFakeTimers();
      appMock.isPackaged = true;
      const release = vi.fn().mockResolvedValue(undefined);
      const guard = vi.fn().mockResolvedValue({ release });
      const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
      autoUpdaterService.initialize();
      autoUpdaterService.setInstallGuard(guard);
      autoUpdaterService.triggerEventForTest('update-downloaded', { version: '2.2.0' });
      if (platform === 'darwin') getNativeUpdateDownloadedHandler()();
      await autoUpdaterService.quitAndInstall();
      expect(release).not.toHaveBeenCalled();
      const launchError = new Error('asynchronous installer launch failure');
      if (platform === 'darwin') getNativeErrorHandler()(launchError);
      else autoUpdaterService.triggerEventForTest('error', launchError);
      await vi.advanceTimersByTimeAsync(1001);
      expect(release).toHaveBeenCalledTimes(1);
      expect(appMock.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15000);
      expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
      await autoUpdaterService.quitAndInstall();
      expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(2);
      expect(guard).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['rejects', 'resolves'] as const)(
    'gates the queued Windows quit until real NSIS async spawn %s',
    async (outcome) => {
      setPlatform('win32');
      vi.useFakeTimers();
      const { NsisUpdater } = await import('electron-updater/out/NsisUpdater');
      let rejectSpawn!: (error: Error) => void;
      let resolveSpawn!: (value: boolean) => void;
      const spawnLog = vi.fn(
        () =>
          new Promise<boolean>((resolve, reject) => {
            resolveSpawn = resolve;
            rejectSpawn = reject;
          })
      );
      const quit = vi.fn();
      const release = vi.fn().mockResolvedValue(undefined);
      const vendor = Object.assign(autoUpdaterMock, {
        app: { quit },
        spawnLog,
        quitAndInstallCalled: false,
        installerPath: 'C:/cached/OpenH3-update.exe',
        downloadedUpdateHelper: null,
        _logger: { info: vi.fn() },
        dispatchError: (error: Error) => {
          getErrorHandler()(error);
        },
      });
      autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
        vendor.quitAndInstallCalled = true;
        const started = NsisUpdater.prototype.doInstall.call(vendor as unknown as InstanceType<typeof NsisUpdater>, {
          isSilent: true,
          isForceRunAfter: true,
          isAdminRightsRequired: false,
        });
        // BaseUpdater schedules AppAdapter.quit after doInstall returns true.
        if (started) setTimeout(() => vendor.app.quit(), 0);
      });
      const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
      autoUpdaterService.initialize();
      autoUpdaterService.setInstallGuard(async () => ({ release }));
      await autoUpdaterService.quitAndInstall();
      await vi.advanceTimersByTimeAsync(0);
      expect(quit).not.toHaveBeenCalled();
      if (outcome === 'rejects') rejectSpawn(Object.assign(new Error('spawn EIO'), { code: 'EIO' }));
      else resolveSpawn(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(quit).toHaveBeenCalledTimes(outcome === 'rejects' ? 0 : 1);
      expect(release).toHaveBeenCalledTimes(outcome === 'rejects' ? 1 : 0);
      expect(vendor.quitAndInstallCalled).toBe(outcome === 'resolves');
      expect(vendor.spawnLog).toBe(spawnLog);
      expect(vendor.app.quit).toBe(quit);
    }
  );

  it.each(['opens', 'returns-error', 'rejects'] as const)(
    'tracks real NSIS ENOENT openPath fallback when it %s',
    async (outcome) => {
      setPlatform('win32');
      vi.useFakeTimers();
      appMock.isPackaged = true;
      const { NsisUpdater } = await import('electron-updater/out/NsisUpdater');
      const testRequire = createRequire(import.meta.url);
      const vendorRequire = createRequire(testRequire.resolve('electron-updater/out/NsisUpdater'));
      const electronPath = vendorRequire.resolve('electron');
      vendorRequire('electron');
      const electronModule = vendorRequire.cache[electronPath]!;
      const originalExports: unknown = electronModule.exports;
      electronModule.exports = { shell: shellMock };
      try {
        let resolveOpen!: (result: string) => void;
        let rejectOpen!: (error: Error) => void;
        shellMock.openPath.mockImplementation(
          () =>
            new Promise<string>((resolve, reject) => {
              resolveOpen = resolve;
              rejectOpen = reject;
            })
        );
        const openPath = shellMock.openPath;
        const spawnLog = vi.fn().mockRejectedValue(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        const quit = vi.fn();
        const release = vi.fn().mockResolvedValue(undefined);
        const vendor = Object.assign(autoUpdaterMock, {
          app: { quit },
          spawnLog,
          quitAndInstallCalled: false,
          installerPath: 'C:/cached/OpenH3-update.exe',
          downloadedUpdateHelper: null,
          _logger: { info: vi.fn() },
          dispatchError: (error: Error) => {
            getErrorHandler()(error);
          },
        });
        autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
          vendor.quitAndInstallCalled = true;
          const started = NsisUpdater.prototype.doInstall.call(vendor as unknown as InstanceType<typeof NsisUpdater>, {
            isSilent: true,
            isForceRunAfter: true,
            isAdminRightsRequired: false,
          });
          if (started) setTimeout(() => vendor.app.quit(), 0);
        });
        const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
        autoUpdaterService.initialize();
        autoUpdaterService.setInstallGuard(async () => ({ release }));
        autoUpdaterService.triggerEventForTest('update-downloaded', { version: '2.2.0' });
        await autoUpdaterService.quitAndInstall();
        await vi.advanceTimersByTimeAsync(0);
        expect(openPath).toHaveBeenCalledExactlyOnceWith(vendor.installerPath);
        expect(quit).not.toHaveBeenCalled();
        if (outcome === 'rejects') rejectOpen(new Error('installer unavailable'));
        else resolveOpen(outcome === 'opens' ? '' : 'The file does not exist');
        await vi.advanceTimersByTimeAsync(0);
        expect(quit).toHaveBeenCalledTimes(outcome === 'opens' ? 1 : 0);
        expect(release).toHaveBeenCalledTimes(outcome === 'opens' ? 0 : 1);
        expect(vendor.quitAndInstallCalled).toBe(outcome === 'opens');
        expect(vendor.spawnLog).toBe(spawnLog);
        expect(vendor.app.quit).toBe(quit);
        expect(shellMock.openPath).toBe(openPath);
        expect(
          JSON.parse(fs.readFileSync(path.join(appMock.getPath('userData'), 'automatic-update-attempt.json'), 'utf8'))
        ).toEqual({ currentVersion: appMock.getVersion(), targetVersion: '2.2.0' });
        await vi.advanceTimersByTimeAsync(15000);
        expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
      } finally {
        electronModule.exports = originalExports;
      }
    }
  );

  const getUpdateDownloadedHandler = (): ((info: { version: string }) => void) => {
    const entry = autoUpdaterMock.on.mock.calls.find(([event]) => event === 'update-downloaded');
    if (!entry) throw new Error('update-downloaded handler not registered');
    return entry[1] as (info: { version: string }) => void;
  };

  const getNativeUpdateDownloadedHandler = (): (() => void) => {
    const entry = nativeAutoUpdaterMock.on.mock.calls.find(([event]) => event === 'update-downloaded');
    if (!entry) throw new Error('native update-downloaded handler not registered');
    return entry[1] as () => void;
  };

  const getNativeErrorHandler = (): ((error: Error) => void) => {
    const entry = nativeAutoUpdaterMock.on.mock.calls.find(([event]) => event === 'error');
    if (!entry) throw new Error('native error handler not registered');
    return entry[1] as (error: Error) => void;
  };

  const getCheckingForUpdateHandler = (): (() => void) => {
    const entry = autoUpdaterMock.on.mock.calls.find(([event]) => event === 'checking-for-update');
    if (!entry) throw new Error('checking-for-update handler not registered');
    return entry[1] as () => void;
  };

  it('clarifies the Squirrel bundle error in dev mode', async () => {
    appMock.isPackaged = false;
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    const statuses: Array<{ status: string; error?: string }> = [];
    autoUpdaterService.on('update-status', (s: { status: string; error?: string }) => statuses.push(s));

    getErrorHandler()(new Error('Could not locate update bundle for com.github.Electron within file:///tmp/x'));

    const errorStatus = statuses.find((s) => s.status === 'error');
    expect(errorStatus?.error).toContain('[dev]');
    expect(errorStatus?.error).toContain('Could not locate update bundle');
  });

  it('passes through unrelated auto-updater errors verbatim', async () => {
    appMock.isPackaged = false;
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    const statuses: Array<{ status: string; error?: string }> = [];
    autoUpdaterService.on('update-status', (s: { status: string; error?: string }) => statuses.push(s));

    getErrorHandler()(new Error('network timeout'));

    const errorStatus = statuses.find((s) => s.status === 'error');
    expect(errorStatus?.error).toBe('network timeout');
  });

  it('reuses the active auto-update download promise', async () => {
    let resolveDownload!: () => void;
    autoUpdaterMock.downloadUpdate.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDownload = resolve;
        })
    );

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    const first = autoUpdaterService.downloadUpdate();
    const second = autoUpdaterService.downloadUpdate();

    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);

    resolveDownload();
    await expect(first).resolves.toEqual({ success: true });
    await expect(second).resolves.toEqual({ success: true });
  });

  it('allows a new auto-update download after a terminal updater event', async () => {
    autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined);

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    await expect(autoUpdaterService.downloadUpdate()).resolves.toEqual({ success: true });
    getUpdateDownloadedHandler()({ version: '2.2.0' });
    await expect(autoUpdaterService.downloadUpdate()).resolves.toEqual({ success: true });

    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('passes a cancellation token to auto-updater and cancels it on cancelDownload', async () => {
    let resolveDownload!: () => void;
    autoUpdaterMock.downloadUpdate.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDownload = resolve;
        })
    );

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    const download = autoUpdaterService.downloadUpdate();

    const token = autoUpdaterMock.downloadUpdate.mock.calls[0]?.[0] as
      | { cancel: () => void; cancelled: boolean }
      | undefined;
    expect(token).toBeTruthy();
    expect(token?.cancelled).toBe(false);

    await expect(autoUpdaterService.cancelDownload()).resolves.toEqual({ success: true });

    expect(token?.cancelled).toBe(true);

    resolveDownload();
    await expect(download).resolves.toEqual({ success: true });
  });

  it('does not contact the update feed when no downloaded cache exists', async () => {
    autoUpdaterMock.getOrCreateDownloadHelper.mockResolvedValue({ cacheDirForPendingUpdate: '/missing-update-cache' });
    const exists = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    try {
      const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
      autoUpdaterService.initialize();
      autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
      await expect(autoUpdaterService.restoreDownloadedUpdateIfAvailable()).resolves.toEqual({
        success: true,
        data: { ready: false },
      });
      expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();
    } finally {
      exists.mockRestore();
    }
  });

  it('restores a completed cached auto-update when the downloaded package validates', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const updateInfo = {
      version: '2.1.14',
      files: [{ url: 'AionUi-2.1.14-mac.zip', sha512: 'sha512-value' }],
      path: 'AionUi-2.1.14-mac.zip',
      sha512: 'sha512-value',
      releaseDate: '2026-06-08T00:00:00.000Z',
    };
    const fileInfo = {
      url: new URL('https://static.aionui.com/releases/2.1.14/AionUi-2.1.14-mac.zip'),
      info: { url: 'AionUi-2.1.14-mac.zip', sha512: 'sha512-value' },
    };
    const cachedUpdatePath = path.join('/cache/pending', 'AionUi-2.1.14-mac.zip');
    const validateDownloadedPath = vi.fn().mockResolvedValue(cachedUpdatePath);

    autoUpdaterMock.checkForUpdates.mockImplementation(async () => {
      (autoUpdaterMock as { updateInfoAndProvider?: unknown }).updateInfoAndProvider = {
        info: updateInfo,
        provider: { resolveFiles: vi.fn(() => [fileInfo]) },
      };
      return { isUpdateAvailable: true, updateInfo };
    });
    autoUpdaterMock.getOrCreateDownloadHelper.mockResolvedValue({
      cacheDirForPendingUpdate: '/cache/pending',
      validateDownloadedPath,
    });
    autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined);

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    await expect(autoUpdaterService.restoreDownloadedUpdateIfAvailable()).resolves.toEqual({
      success: true,
      data: {
        ready: true,
        version: '2.1.14',
        currentVersion: '2.1.13',
        filePath: cachedUpdatePath,
      },
    });
    expect(validateDownloadedPath).toHaveBeenCalledWith(cachedUpdatePath, updateInfo, fileInfo, expect.anything());
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not restore a cached auto-update when the downloaded package is missing or invalid', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const updateInfo = {
      version: '2.1.14',
      files: [{ url: 'AionUi-2.1.14-mac.zip', sha512: 'sha512-value' }],
      path: 'AionUi-2.1.14-mac.zip',
      sha512: 'sha512-value',
      releaseDate: '2026-06-08T00:00:00.000Z',
    };
    const fileInfo = {
      url: new URL('https://static.aionui.com/releases/2.1.14/AionUi-2.1.14-mac.zip'),
      info: { url: 'AionUi-2.1.14-mac.zip', sha512: 'sha512-value' },
    };
    const validateDownloadedPath = vi.fn().mockResolvedValue(null);

    autoUpdaterMock.checkForUpdates.mockImplementation(async () => {
      (autoUpdaterMock as { updateInfoAndProvider?: unknown }).updateInfoAndProvider = {
        info: updateInfo,
        provider: { resolveFiles: vi.fn(() => [fileInfo]) },
      };
      return { isUpdateAvailable: true, updateInfo };
    });
    autoUpdaterMock.getOrCreateDownloadHelper.mockResolvedValue({
      cacheDirForPendingUpdate: '/cache/pending',
      validateDownloadedPath,
    });

    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    await expect(autoUpdaterService.restoreDownloadedUpdateIfAvailable()).resolves.toEqual({
      success: true,
      data: { ready: false },
    });
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled();
  });

  it('waits on macOS when service downloaded but native install readiness has not arrived', async () => {
    setPlatform('darwin');
    vi.useFakeTimers();
    const cleanup = vi.fn();
    const statuses: Array<{ status: string; error?: string }> = [];
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.setBeforeQuitAndInstall(cleanup);
    autoUpdaterService.on('update-status', (status: { status: string; error?: string }) => statuses.push(status));
    getUpdateDownloadedHandler()({ version: '2.2.0' });

    const installPromise = autoUpdaterService.quitAndInstall();
    await Promise.resolve();

    expect(statuses.some((status) => status.status === 'preparing-install')).toBe(true);
    expect(cleanup).not.toHaveBeenCalled();
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();

    getNativeUpdateDownloadedHandler()();
    await installPromise;

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
    expectHandoffErrorHandlerRemoved();
    expect(diagnosticsMock.recordAutoUpdateQuitAndInstall).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(appMock.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(appMock.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('starts native macOS staging only after explicit install confirmation', async () => {
    setPlatform('darwin');
    vi.useFakeTimers();
    const cleanup = vi.fn();
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.setBeforeQuitAndInstall(cleanup);
    getUpdateDownloadedHandler()({ version: '2.2.0' });
    expect(autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
    expect(nativeAutoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();
    nativeAutoUpdaterMock.checkForUpdates.mockImplementationOnce(() => {
      queueMicrotask(() => getNativeUpdateDownloadedHandler()());
    });
    const install = autoUpdaterService.quitAndInstall().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await install;
    expect(nativeAutoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(result).toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
  });

  it('rejects a synchronous native staging failure without stopping the backend and permits retry', async () => {
    setPlatform('darwin');
    vi.useFakeTimers();
    const cleanup = vi.fn();
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.setBeforeQuitAndInstall(cleanup);
    getUpdateDownloadedHandler()({ version: '2.2.0' });
    nativeAutoUpdaterMock.checkForUpdates.mockImplementationOnce(() => {
      throw new Error('native staging rejected');
    });
    const failure = autoUpdaterService.quitAndInstall().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await failure).toMatchObject({ message: 'update.errors.prepareInstallFailed' });
    expect(cleanup).not.toHaveBeenCalled();
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    expect(appMock.exit).not.toHaveBeenCalled();
    nativeAutoUpdaterMock.checkForUpdates.mockImplementationOnce(() => {
      queueMicrotask(() => getNativeUpdateDownloadedHandler()());
    });
    const retry = autoUpdaterService.quitAndInstall().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await retry).toBeUndefined();
    expect(nativeAutoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('does not quit on macOS when native updater reports readiness error first', async () => {
    setPlatform('darwin');
    const statuses: Array<{ status: string; error?: string }> = [];
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.on('update-status', (status: { status: string; error?: string }) => statuses.push(status));
    getUpdateDownloadedHandler()({ version: '2.2.0' });

    const installPromise = autoUpdaterService.quitAndInstall();
    await Promise.resolve();
    getNativeErrorHandler()(new Error('native failed'));

    await expect(installPromise).rejects.toThrow('update.errors.prepareInstallFailed');
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({
      status: 'error',
      error: 'update.errors.prepareInstallFailed',
    });
  });

  it('does not quit on macOS when native updater readiness times out', async () => {
    setPlatform('darwin');
    vi.useFakeTimers();
    const statuses: Array<{ status: string; error?: string }> = [];
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.on('update-status', (status: { status: string; error?: string }) => statuses.push(status));
    getUpdateDownloadedHandler()({ version: '2.2.0' });

    const installPromise = autoUpdaterService.quitAndInstall();
    await Promise.resolve();
    const installRejection = expect(installPromise).rejects.toThrow('update.errors.prepareInstallTimeout');
    await vi.advanceTimersByTimeAsync(60_000);

    await installRejection;
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({
      status: 'error',
      error: 'update.errors.prepareInstallTimeout',
    });
  });

  it('resets macOS native readiness when a new update check starts', async () => {
    setPlatform('darwin');
    const cleanup = vi.fn();
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.setBeforeQuitAndInstall(cleanup);
    getUpdateDownloadedHandler()({ version: '2.2.0' });
    getNativeUpdateDownloadedHandler()();
    getCheckingForUpdateHandler()();
    getUpdateDownloadedHandler()({ version: '2.3.0' });

    const installPromise = autoUpdaterService.quitAndInstall();
    await Promise.resolve();

    expect(cleanup).not.toHaveBeenCalled();
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();

    getNativeUpdateDownloadedHandler()();
    await installPromise;

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
  });

  it('rejects a pending macOS install wait when a new update check starts', async () => {
    setPlatform('darwin');
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    getUpdateDownloadedHandler()({ version: '2.2.0' });

    const installPromise = autoUpdaterService.quitAndInstall();
    await Promise.resolve();
    const installRejection = expect(installPromise).rejects.toThrow('update.errors.prepareInstallFailed');

    getCheckingForUpdateHandler()();

    await installRejection;
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
  });

  it('broadcasts an error when pre-install cleanup fails after macOS readiness', async () => {
    setPlatform('darwin');
    const cleanupError = new Error('cleanup failed');
    const statuses: Array<{ status: string; error?: string }> = [];
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.setBeforeQuitAndInstall(async () => {
      throw cleanupError;
    });
    autoUpdaterService.on('update-status', (status: { status: string; error?: string }) => statuses.push(status));
    getUpdateDownloadedHandler()({ version: '2.2.0' });

    const installPromise = autoUpdaterService.quitAndInstall();
    await Promise.resolve();
    getNativeUpdateDownloadedHandler()();

    await expect(installPromise).rejects.toThrow('cleanup failed');
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({
      status: 'error',
      error: 'update.errors.prepareInstallFailed',
    });
  });

  it('does not force exit when quitAndInstall handoff throws', async () => {
    setPlatform('darwin');
    vi.useFakeTimers();
    const statuses: Array<{ status: string; error?: string }> = [];
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('handoff failed');
    });
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.on('update-status', (status: { status: string; error?: string }) => statuses.push(status));
    getUpdateDownloadedHandler()({ version: '2.2.0' });
    getNativeUpdateDownloadedHandler()();

    await expect(autoUpdaterService.quitAndInstall()).rejects.toThrow('update.errors.prepareInstallFailed');

    expectHandoffErrorHandlerRemoved();
    expect(diagnosticsMock.recordAutoUpdateQuitAndInstall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1001);
    expect(appMock.exit).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({
      status: 'error',
      error: 'update.errors.prepareInstallFailed',
    });
  });

  it.each(['win32', 'linux'] as const)(
    'keeps %s quitAndInstall native without a force-exit timer',
    async (platform) => {
      setPlatform(platform);
      vi.useFakeTimers();
      const cleanup = vi.fn();
      const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

      autoUpdaterService.initialize();
      autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
      autoUpdaterService.setBeforeQuitAndInstall(cleanup);

      await autoUpdaterService.quitAndInstall();

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
      expect(nativeAutoUpdaterMock.on).not.toHaveBeenCalled();
      expect(diagnosticsMock.recordAutoUpdateQuitAndInstall).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1001);
      expect(appMock.exit).not.toHaveBeenCalled();
      expectHandoffErrorHandlerRemoved();
    }
  );

  it.each(['win32', 'darwin', 'linux'] as const)(
    'rejects a synchronous %s install error emitted without throwing',
    async (platform) => {
      setPlatform(platform);
      vi.useFakeTimers();
      const handoffError = new Error("No update filepath provided, can't quit and install");
      const statuses: Array<{ status: string; error?: string }> = [];
      const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
      autoUpdaterService.initialize();
      autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
      autoUpdaterService.on('update-status', (status: { status: string; error?: string }) => statuses.push(status));
      if (platform === 'darwin') {
        getUpdateDownloadedHandler()({ version: '2.2.0' });
        getNativeUpdateDownloadedHandler()();
      }
      autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
        for (const handler of getActiveErrorHandlers()) handler(handoffError);
      });

      const installPromise = autoUpdaterService.quitAndInstall();
      await expect(installPromise).rejects.toMatchObject({
        message: 'update.errors.prepareInstallFailed',
        cause: handoffError,
      });
      expect(await installPromise.catch((error: Error) => error.cause)).toBe(handoffError);

      expect(statuses).toContainEqual({ status: 'error', error: handoffError.message });
      expect(statuses.at(-1)).toEqual({ status: 'error', error: 'update.errors.prepareInstallFailed' });
      expect(diagnosticsMock.recordAutoUpdateQuitAndInstall).not.toHaveBeenCalled();
      expectHandoffErrorHandlerRemoved();
      await vi.advanceTimersByTimeAsync(1001);
      expect(appMock.exit).not.toHaveBeenCalled();
    }
  );

  it('normalizes a synchronous non-Error rejection without coercing its payload', async () => {
    setPlatform('linux');
    vi.useFakeTimers();
    const stringify = vi.fn(() => {
      throw new Error('must not coerce rejection payload');
    });
    const rejection = { message: 'native rejected the handoff', toString: stringify };
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
      for (const handler of getActiveErrorHandlers()) handler(rejection);
    });

    await expect(autoUpdaterService.quitAndInstall()).rejects.toMatchObject({
      message: 'update.errors.prepareInstallFailed',
      cause: expect.objectContaining({ message: 'Auto-updater rejected the install handoff' }),
    });
    expect(stringify).not.toHaveBeenCalled();
    expect(diagnosticsMock.recordAutoUpdateQuitAndInstall).not.toHaveBeenCalled();
    expectHandoffErrorHandlerRemoved();
    await vi.advanceTimersByTimeAsync(1001);
    expect(appMock.exit).not.toHaveBeenCalled();
  });

  it('uses a silent restart handoff for user-confirmed Windows updates without automatic app-quit installs', async () => {
    setPlatform('win32');
    const cleanup = vi.fn();
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');

    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));
    autoUpdaterService.setBeforeQuitAndInstall(cleanup);

    await autoUpdaterService.quitAndInstall();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
  });

  it('moves the process cwd to temp before the Windows updater handoff', async () => {
    setPlatform('win32');
    const originalCwd = process.cwd();
    const expectedCwd = path.join(appMock.getPath('temp'), 'openh3-updater-cwd');
    const { autoUpdaterService } = await import('@/process/services/autoUpdaterService');
    autoUpdaterService.initialize();
    autoUpdaterService.setInstallGuard(async () => ({ release: vi.fn() }));

    await autoUpdaterService.quitAndInstall();

    expect(fs.statSync(expectedCwd).isDirectory()).toBe(true);
    expect(process.chdir).toHaveBeenCalledWith(expectedCwd);
    expect(process.cwd()).toBe(originalCwd);
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
  });
});

describe('background update schedule', () => {
  it('delays 30 seconds, repeats every 6 hours, and disposes timers', async () => {
    vi.useFakeTimers();
    try {
      const { scheduleUpdateChecks } = await import('@/process/services/autoUpdaterService');
      const check = vi.fn();
      const stop = scheduleUpdateChecks(check);
      await vi.advanceTimersByTimeAsync(29999);
      expect(check).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
      expect(check).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Windows updater installer contract', () => {
  it('passes update, silent and restart flags without requesting data deletion', async () => {
    const { NsisUpdater } = await import('electron-updater/out/NsisUpdater');
    const spawnLog = vi.fn().mockResolvedValue(true);
    const updater = {
      installerPath: 'C:/cached/OpenH3-update.exe',
      installDirectory: 'C:/Apps/OpenH3',
      downloadedUpdateHelper: null,
      spawnLog,
      _logger: { info: vi.fn() },
    };
    const result = NsisUpdater.prototype.doInstall.call(updater as unknown as InstanceType<typeof NsisUpdater>, {
      isSilent: true,
      isForceRunAfter: true,
      isAdminRightsRequired: false,
    });
    expect(result).toBe(true);
    expect(spawnLog).toHaveBeenCalledWith(updater.installerPath, [
      '--updated',
      '/S',
      '--force-run',
      '/D=' + updater.installDirectory,
    ]);
    expect(spawnLog.mock.calls[0][1]).not.toContain('--delete-app-data');
  });
});
