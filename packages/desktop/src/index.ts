/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

// configureChromium sets app name (dev isolation) and Chromium flags — must run before
// ANY module that calls app.getPath('userData'), because Electron caches the path on first call.
import './process/utils/configureChromium';
import { installGpuCrashHandler } from './process/utils/gpuRecovery';
import { describeUncaughtError } from './process/utils/describeUncaughtError';
import type { UncaughtErrorDiagnostics } from './process/utils/describeUncaughtError';
import { createRendererRecoveryPolicy } from './process/utils/rendererRecovery';
import { captureBackendStartupFailure, initSentry, scheduleStartupLogReport, setSentryDeviceId } from './sentry';

initSentry();

import './process/utils/configureConsoleLog';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, powerMonitor, session, shell } from 'electron';
import fixPath from 'fix-path';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { acquireUpdateInstallLease } from './process/startup/updateInstallGuard';
import { initMainAdapterWithWindow } from './common/adapter/main';
import { ipcBridge } from './common';
import { initializeProcess } from './process';
import { createBackendMigrationReadiness, startBackendOrExit } from './process/startup/backendStartup';
import { assertStartupArchitectureCompatible } from './process/startup/architectureCompatibility';
import { classifyBackendStartupFailure } from './process/startup/backendStartupFailure';
import { installQuitCleanup } from './process/startup/quitCleanup';
import { createShutdownRelaunchGate, shouldRegisterBackendStartup } from './process/startup/singleInstanceGating';
import { ProcessConfig } from './process/utils/initStorage';
import type { BackendStartupFailureInfo } from './common/types/platform/electron';
import { registerWindowMaximizeListeners } from '@process/bridge';
import { BackendLifecycleManager, findAvailablePort } from '@openh3/web-host';
import { pathToFileURL } from 'node:url';
import { createCloudAccountClient, trustedCloudSender } from '@process/bridge/applicationBridgeCore/cloudAccount';
import type { CloudAccountRequest } from '@/common/types/platform/cloudAccount';
import { createContentRuntime } from './process/services/contentCatalog/builtin';
let contentRuntime: Awaited<ReturnType<typeof createContentRuntime>> | undefined;
import { resolveBinaryPath } from '@process/backend';
import './process/bridge/feedbackBridge';
import { wasLaunchedAtLogin } from '@process/bridge/applicationBridge';
import { onLanguageChanged } from './process/bridge/systemSettingsBridge';
import i18n, { setInitialLanguage } from '@process/services/i18n';
import { setupApplicationMenu, setupContentContextMenus } from './process/utils/appMenu';

setupContentContextMenus();
import { startWebHost } from '@openh3/web-host';
import { initializeZoomFactor, setupZoomForWindow } from './process/utils/zoom';
import { hydrateWindowsProcessPath } from './process/startup/windowsPath';
import { registerWindowsAppUserModelId } from './process/startup/windowsAppUserModelId';
import {
  MIN_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  attachWindowBoundsPersistence,
  loadSavedWindowBounds,
  resolveInitialBounds,
} from './process/utils/windowBounds';
import {
  clearPendingDeepLinkUrl,
  getPendingDeepLinkUrl,
  handleDeepLinkUrl,
  isDeepLinkUrl,
  LEGACY_PROTOCOL_SCHEME,
  PROTOCOL_SCHEME,
} from './process/utils/deepLink';
import {
  bindMainWindowReferences,
  showAndFocusMainWindow,
  showOrCreateMainWindow,
} from './process/utils/mainWindowLifecycle';
import {
  loadUserWebUIConfig,
  resolveRemoteAccess,
  resolveWebUIPort,
  restoreDesktopWebUIFromPreferences,
} from './process/utils/webuiConfig';
import {
  createOrUpdateTray,
  destroyTray,
  getCloseToTrayEnabled,
  getIsQuitting,
  refreshTrayMenu,
  setCloseToTrayEnabled,
  setIsQuitting,
} from './process/utils/tray';
import { readCloseToTraySetting } from './process/utils/closeToTraySetting';
import { MediaServiceProcess, selectMediaPort } from './process/services/media/MediaServiceProcess';
// @ts-expect-error - electron-squirrel-startup doesn't have types
import electronSquirrelStartup from 'electron-squirrel-startup';

// ============ Single Instance Lock ============
// Acquire lock early so the second instance quits before doing unnecessary work.
// When a second instance starts (e.g. from protocol URL), it sends its data
// to the first instance via second-instance event, then quits.
const isE2ETestMode = process.env.AIONUI_E2E_TEST === '1';
const skipSingleInstanceLock =
  isE2ETestMode || (process.env.OPENH3_MULTI_INSTANCE ?? process.env.AIONUI_MULTI_INSTANCE) === '1';
const deepLinkFromArgv = process.argv.find(isDeepLinkUrl);
const gotTheLock = skipSingleInstanceLock ? true : app.requestSingleInstanceLock({ deepLinkUrl: deepLinkFromArgv });
const deferLaunchDuringShutdown = createShutdownRelaunchGate({
  isQuitting: getIsQuitting,
  relaunch: (deepLinkUrl) => {
    console.info('[OpenH3] Launch requested during shutdown; relaunching after cleanup');
    app.relaunch(
      deepLinkUrl
        ? { args: [...process.argv.slice(1).filter((argument) => !isDeepLinkUrl(argument)), deepLinkUrl] }
        : undefined
    );
  },
});
if (!gotTheLock) {
  console.warn('[OpenH3] Another instance is already running; current process will exit.');
  app.quit();
} else {
  app.on('second-instance', (_event, argv, _workingDirectory, additionalData) => {
    // Prefer additionalData (reliable on all platforms), fallback to argv scan
    const deepLinkUrl = (additionalData as { deepLinkUrl?: string })?.deepLinkUrl || argv.find(isDeepLinkUrl);
    if (deferLaunchDuringShutdown(deepLinkUrl)) return;
    if (deepLinkUrl) {
      handleDeepLinkUrl(deepLinkUrl);
    }
    // Focus existing window or recreate one if needed.
    if (isWebUIMode || isResetPasswordMode) {
      return;
    }

    // Skip window creation if app hasn't finished initializing
    if (!appReadyDone) return;

    if (app.isReady()) {
      showOrCreateMainWindow({
        mainWindow,
        createWindow: () => {
          console.log('[OpenH3] second-instance received with no active main window, recreating main window');
          createWindow();
        },
      });
    }
  });
}

// Align GUI-launched PATH with what local CLIs expect on each desktop OS.
if (process.platform === 'darwin' || process.platform === 'linux') {
  fixPath();

  // Supplement nvm paths that fix-path might miss (nvm is often only in .zshrc, not .zshenv)
  const nvmDir = process.env.NVM_DIR || path.join(process.env.HOME || '', '.nvm');
  const nvmVersionsDir = path.join(nvmDir, 'versions', 'node');
  if (fs.existsSync(nvmVersionsDir)) {
    try {
      const versions = fs.readdirSync(nvmVersionsDir);
      const nvmPaths = versions.map((v) => path.join(nvmVersionsDir, v, 'bin')).filter((p) => fs.existsSync(p));
      if (nvmPaths.length > 0) {
        const currentPath = process.env.PATH || '';
        const missingPaths = nvmPaths.filter((p) => !currentPath.includes(p));
        if (missingPaths.length > 0) {
          process.env.PATH = [...missingPaths, currentPath].join(path.delimiter);
        }
      }
    } catch {
      // Ignore errors when reading nvm directory
    }
  }
} else if (process.platform === 'win32') {
  hydrateWindowsProcessPath();
  registerWindowsAppUserModelId({ app });
}

// Handle Squirrel startup events (Windows installer)
if (electronSquirrelStartup) {
  app.quit();
}

// Global error handlers for main process
// Sentry automatically captures these, but we keep the handlers to prevent Electron's default error dialog.
// Control flow is unchanged — both handlers still swallow the failure and keep the process alive; they only
// log allow-listed attribution first, because a Sentry event for e.g. `read ECONNRESET` otherwise carries
// nothing but Node-internal frames (TCP.onStreamRead) and cannot be traced back to a subsystem (AIONUI-128).
process.on('uncaughtException', (error, origin) => {
  logUncaught(describeUncaughtError(error, origin));
});

process.on('unhandledRejection', (reason, _promise) => {
  logUncaught(describeUncaughtError(reason, 'unhandledRejection'));
});

function logUncaught(diagnostics: UncaughtErrorDiagnostics): void {
  try {
    console.error(`[OpenH3] ${diagnostics.origin}:`, diagnostics);
  } catch {
    // Logging must never escalate a swallowed error into a fatal one: a throw inside an
    // uncaughtException listener terminates the process, and the log transport itself can
    // fail (e.g. ENOSPC while appending to the daily log file).
  }
}

const hasSwitch = (flag: string) => process.argv.includes(`--${flag}`) || app.commandLine.hasSwitch(flag);
const getSwitchValue = (flag: string): string | undefined => {
  const withEqualsPrefix = `--${flag}=`;
  const equalsArg = process.argv.find((arg) => arg.startsWith(withEqualsPrefix));
  if (equalsArg) {
    return equalsArg.slice(withEqualsPrefix.length);
  }

  const argIndex = process.argv.indexOf(`--${flag}`);
  if (argIndex !== -1) {
    const nextArg = process.argv[argIndex + 1];
    if (nextArg && !nextArg.startsWith('--')) {
      return nextArg;
    }
  }

  const cliValue = app.commandLine.getSwitchValue(flag);
  return cliValue || undefined;
};
const hasCommand = (cmd: string) => process.argv.includes(cmd);

const isWebUIMode = hasSwitch('webui');
const isRemoteMode = hasSwitch('remote');
const isResetPasswordMode = hasCommand('--resetpass');
const isVersionMode = hasCommand('--version') || hasCommand('-v');

// Flag to distinguish intentional quit from unexpected exit in WebUI mode
let isExplicitQuit = false;

// Guard against premature window creation (e.g. macOS 'activate' firing during init).
// The activate event fires on first launch before handleAppReady finishes initializeProcess(),
// causing the renderer to load and compete with initStorage on the serial configFile queue,
// which blocks startup for 100-265 seconds.
let appReadyDone = false;

let mainWindow: BrowserWindow;
// Inherited only by owned child services, never sent to the renderer.
const updateControlToken = randomBytes(32).toString('hex');
process.env.OPENH3_UPDATE_CONTROL_TOKEN = updateControlToken;
const backendManager = new BackendLifecycleManager(
  {
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath('userData'),
  },
  resolveBinaryPath
);
const cloudCapability = randomBytes(32).toString('hex');
const mediaIdentity = generateKeyPairSync('ed25519');
backendManager.configureCloudAccount(cloudCapability);
backendManager.configurePaperApproval(async ({ plot, text, texts, image, images, bytes, price }) => {
  const details = [i18n.t('common.paperApproval.input', { bytes, text, texts })];
  if (plot) {
    details.push(i18n.t('common.paperApproval.code'));
  } else {
    details.push(i18n.t('common.paperApproval.images', { image, images }));
    if (price && price.unit !== 'second') {
      const amount = price.usd.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
      details.push(i18n.t(price.from ? 'common.paperApproval.starting' : 'common.paperApproval.price', { amount }));
    }
  }
  details.push(i18n.t('common.paperApproval.billing'));
  const result = await dialog.showMessageBox({
    type: 'warning',
    message: i18n.t(plot ? 'common.paperApproval.plot' : 'common.paperApproval.diagram'),
    detail: details.join('\n\n'),
    buttons: [i18n.t('common.cancel'), i18n.t('common.paperApproval.allow')],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return result.response === 1;
});
const cloudClient = createCloudAccountClient(
  () => (backendManager.status === 'running' ? backendManager.port : 0),
  cloudCapability,
  fetch,
  (url) => shell.openExternal(url)
);
const cloudRendererUrls = [
  pathToFileURL(path.join(__dirname, '../renderer/index.html')).href,
  ...(!app.isPackaged && process.env.ELECTRON_RENDERER_URL ? [process.env.ELECTRON_RENDERER_URL] : []),
];
ipcMain.handle('cloud-account:operation', (event, request: CloudAccountRequest) => {
  if (!trustedCloudSender(event, mainWindow?.webContents, cloudRendererUrls))
    return { success: false, code: 'LOCAL_AUTH_REQUIRED', error: 'Cloud account request failed' };
  return cloudClient(request);
});
let disposeCronResumeListener: (() => void) | null = null;

// Flag tracking whether the backend subprocess started successfully. Read by
// the deferred runBackendMigrations trigger in createWindow().
let backendStartedOk = false;
let backendStartupFailed = false;
let backendStartupFailureInfo: BackendStartupFailureInfo | null = null;
let rendererInitialLanguage: string | null = null;
let ensureAdminUserPromise: Promise<void> | null = null;
let mediaServiceProcess: MediaServiceProcess | null = null;
ipcMain.handle('media-service:get-ui-token', (event) =>
  trustedCloudSender(event, mainWindow?.webContents, cloudRendererUrls) && mediaServiceProcess?.updateEndpoint
    ? mediaServiceProcess.uiToken
    : null
);
ipcMain.on('get-media-service-port', (event) => {
  event.returnValue = mediaServiceProcess?.port ?? 33002;
});

ipcMain.on('get-backend-port', (event) => {
  event.returnValue = backendManager.port;
});

ipcMain.on('get-initial-language', (event) => {
  event.returnValue = rendererInitialLanguage;
});

ipcMain.on('get-backend-startup-failed', (event) => {
  event.returnValue = backendStartupFailed;
});

ipcMain.on('get-backend-startup-failure', (event) => {
  event.returnValue = backendStartupFailureInfo;
});

ipcMain.handle('backend:recover-corrupted-database', async () => {
  const { recoverCorruptedDatabaseAfterUserConfirmation } = await import('./process/startup/recoverCorruptedDatabase');

  await recoverCorruptedDatabaseAfterUserConfirmation({
    getFailure: () => backendStartupFailureInfo,
    stopBackend: () => backendManager.stop(),
    startBackendWithRecovery: async () => {
      try {
        const { getDataPath } = await import('./process/utils/utils');
        const { getSystemDir } = await import('./process/utils/initStorage');
        const sysDir = getSystemDir();
        const backendPort = await backendManager.start(
          getDataPath(),
          sysDir.logDir,
          {
            cacheDir: sysDir.cacheDir,
            workDir: sysDir.workDir,
            logDir: sysDir.logDir,
          },
          {
            allowPendingOnHealthTimeout: false,
            onHealthTimeout: async (error) => {
              markBackendStartupFailed(error);
              await captureBackendStartupFailure(error);
            },
            onPendingExit: async (error) => {
              markBackendStartupFailed(error);
              await captureBackendStartupFailure(error);
            },
            onReady: (backendPort) => {
              markBackendReady(backendPort, 'backendManager.recoverCorruptedDatabase.lateReady');
            },
          },
          undefined,
          { recoverCorruptedDatabase: true }
        );
        await mediaServiceProcess?.setBackendPort(backendPort).catch((error: unknown) => {
          console.warn('[OpenH3] Media service Core connection refresh failed:', error);
        });
        return backendPort;
      } catch (error) {
        markBackendStartupFailed(error);
        await captureBackendStartupFailure(error);
        throw error;
      }
    },
    markReady: markBackendReady,
    reloadMainWindow: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reload();
      }
    },
    logInfo: console.info,
    logWarn: console.warn,
  });
});

// Push the latest backend startup state to the renderer so it can either show
// the "starting" view, switch to the honest-failure view, or return to the App.
// The renderer only reads window.__backendStartupFailure once at preload; this
// channel delivers subsequent ready/exit transitions.
function broadcastBackendStartupState(state: BackendStartupFailureInfo | null): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('backend-startup-state', state);
  }
}

function markBackendStartupFailed(error: unknown): void {
  backendStartupFailed = true;
  // Stamp the currently installed app version so failure dialogs (notably the
  // downgrade "update AionUi" dialog) can tell the user which version they are
  // on now — i.e. that they need something newer than this.
  backendStartupFailureInfo = { ...classifyBackendStartupFailure(error), appVersion: app.getVersion() };
  (globalThis as typeof globalThis & { __backendStartupFailed?: boolean }).__backendStartupFailed = true;
  broadcastBackendStartupState(backendStartupFailureInfo);
}

function registerCronResumeBridge(backendPort: number): void {
  disposeCronResumeListener?.();

  const onResume = () => {
    void fetch(`http://127.0.0.1:${backendPort}/api/cron/internal/system-resume`, {
      method: 'POST',
      headers: {
        'x-aionui-internal': '1',
      },
    }).catch((error) => {
      console.error('[OpenH3] Failed to notify backend about system resume:', error);
    });
  };

  powerMonitor.on('resume', onResume);
  disposeCronResumeListener = () => {
    powerMonitor.removeListener('resume', onResume);
  };
}

/**
 * Run one-shot backend migrations after the renderer has loaded. Some steps
 * (ConfigStorage.get, ipcBridge.listProviders) route through the renderer via
 * BroadcastChannel, so invoking them before the renderer exists deadlocks the
 * main process. The renderer can also await the same promise before reading
 * bootstrap-dependent catalogs.
 */
const waitForBackendMigrations = createBackendMigrationReadiness(async () => {
  try {
    const { runBackendMigrations } = await import('./process/utils/runBackendMigrations');
    const ready = await runBackendMigrations(ProcessConfig);
    console.info('[OpenH3] runBackendMigrations finished, required media bootstrap ready: %s', ready);
    return ready;
  } catch (error) {
    console.error('[OpenH3] Backend migration hook threw:', error);
    return false;
  }
});
const scheduleBackendMigrations = (): Promise<boolean> | null => (backendStartedOk ? waitForBackendMigrations() : null);

ipcMain.handle('backend:wait-for-migrations', async () => {
  const migrations = scheduleBackendMigrations();
  if (!migrations) return false;
  return migrations;
});

function exposeBackendPort(backendPort: number): void {
  // Expose the backend port to main-process callers of httpBridge (e.g. the
  // one-shot assistant migration hook below). Must land BEFORE any
  // ipcBridge.* invoke from the main process — the renderer side reads
  // window.__backendPort via preload, but main has no `window`.
  (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort = backendPort;
  void mediaServiceProcess?.setBackendPort(backendPort).catch((error: unknown) => {
    console.warn('[OpenH3] Media service Core connection refresh failed:', error);
  });
}

function ensureAdminUserOnce(backendPort: number): Promise<void> {
  if (!ensureAdminUserPromise) {
    ensureAdminUserPromise = (async () => {
      try {
        const { ensureAdminUser } = await import('./process/utils/ensureAdminUser');
        await ensureAdminUser(backendPort);
      } catch (err) {
        console.error('[WebUI] ensureAdminUser failed:', err);
      }
    })();
  }
  return ensureAdminUserPromise;
}

function markBackendReady(backendPort: number, source: string): void {
  if (backendStartedOk) return;
  console.log(`[OpenH3] ${source} ready (port=${backendPort})`);
  exposeBackendPort(backendPort);
  registerCronResumeBridge(backendPort);
  backendStartedOk = true;
  backendStartupFailed = false;
  backendStartupFailureInfo = null;
  (globalThis as typeof globalThis & { __backendStartupFailed?: boolean }).__backendStartupFailed = false;
  // Backend is ready: tell the renderer to drop any "starting" view and show the App.
  broadcastBackendStartupState(null);
  void ensureAdminUserOnce(backendPort);
  // Keep migrations deferred until the renderer has finished loading. Several
  // legacy migration steps use renderer-backed storage IPC; starting them from
  // the backend-ready callback can leave the shared promise waiting forever
  // before a renderer exists.
}

function resolveDebugBackendStartupFailure(): BackendStartupFailureInfo | null {
  const reason = process.env.AIONUI_DEBUG_BACKEND_STARTUP_FAILURE as BackendStartupFailureInfo['reason'] | undefined;
  if (!reason) {
    return null;
  }
  if ((app.isPackaged && !isE2ETestMode) || isWebUIMode || isResetPasswordMode) {
    console.warn('[OpenH3] Ignoring AIONUI_DEBUG_BACKEND_STARTUP_FAILURE outside desktop dev/e2e mode.');
    return null;
  }

  if (reason === 'backend_incompatible_runtime') {
    return { reason, runtime: 'glibc', requiredVersions: ['2.28'] };
  }
  if (reason === 'backend_package_architecture_mismatch') {
    return {
      reason,
      deviceArch: process.arch === 'arm64' ? 'arm64' : 'x64',
      expectedDownloadArch: process.arch === 'arm64' ? 'arm64' : 'x64',
      packageArch: process.arch === 'arm64' ? 'x64' : 'arm64',
    };
  }
  if (reason === 'backend_startup_failed') {
    return {
      reason,
      backendBoundaryCode: 'E2E_DEBUG_BACKEND_STARTUP_FAILURE',
      backendBoundaryStage: 'debug_injection',
    };
  }
  if (reason === 'backend_incomplete_installation') {
    return {
      reason,
      incompleteInstallationKind: 'missing_directory_resources',
      missingRuntimeDir: true,
      missingResources: ['managed node runtime', 'ACP adapters'],
    };
  }
  if (reason === 'backend_startup_pending_slow') {
    return { reason };
  }
  if (reason === 'backend_startup_exited') {
    return { reason };
  }
  if (reason === 'backend_startup_port_report_timeout') {
    return { reason };
  }

  console.warn(`[OpenH3] Ignoring unknown AIONUI_DEBUG_BACKEND_STARTUP_FAILURE value: ${reason}`);
  return null;
}

function applyDebugBackendStartupFailure(failure: BackendStartupFailureInfo): void {
  backendStartupFailed = true;
  backendStartupFailureInfo = failure;
  (globalThis as typeof globalThis & { __backendStartupFailed?: boolean }).__backendStartupFailed = true;
}

const createWindow = ({ showOnReady = true }: { showOnReady?: boolean } = {}): void => {
  console.log('[OpenH3] Creating main window...');
  const { x: windowX, y: windowY, width: windowWidth, height: windowHeight } = resolveInitialBounds();

  // Windows uses the window icon independently of the executable resource.
  let windowIcon: Electron.NativeImage | undefined;
  if (process.platform !== 'darwin') {
    try {
      const resourcesDir = app.isPackaged ? process.resourcesPath : path.join(process.cwd(), 'resources');
      const iconPath = path.join(resourcesDir, 'app.png');
      if (fs.existsSync(iconPath)) {
        windowIcon = nativeImage.createFromPath(iconPath);
        if (windowIcon.isEmpty()) windowIcon = undefined;
      }
    } catch {
      // An unavailable icon must not prevent startup.
    }
  }

  // Create the browser window.
  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    ...(windowX !== undefined && windowY !== undefined ? { x: windowX, y: windowY } : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false, // Hide until CSS is loaded to prevent FOUC
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    // Custom titlebar configuration / 自定义标题栏配置
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hidden',
          // Align traffic-light vertical center with the titlebar button centers.
          // Titlebar is 45px; buttons are 36px flex-centered → button center y≈22.5.
          // Empirically y=13 places the traffic lights on the same horizontal line
          // as the sidebar / back / forward icons.
          // NOTE: requires a full app restart to take effect (BrowserWindow option).
          trafficLightPosition: { x: 10, y: 13 },
        }
      : { frame: false }),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      webviewTag: true, // 启用 webview 标签用于 HTML 预览 / Enable webview tag for HTML preview
    },
  });
  console.log(`[OpenH3] Main window created (id=${mainWindow.id})`);

  scheduleStartupLogReport(mainWindow);

  // Show window after content is ready to prevent FOUC (Flash of Unstyled Content)
  // Use 'ready-to-show' which fires when renderer has painted first frame,
  // combined with 'did-finish-load' as belt-and-suspenders approach.
  if (showOnReady) {
    const showWindow = () => {
      if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        console.log('[OpenH3] Showing main window');
        mainWindow.show();
        mainWindow.focus();
      }
    };
    mainWindow.once('ready-to-show', () => {
      console.log('[OpenH3] Window ready-to-show');
      showWindow();
    });
    // Belt-and-suspenders: also show on did-finish-load in case ready-to-show already fired
    mainWindow.webContents.once('did-finish-load', () => {
      console.log('[OpenH3] Renderer did-finish-load');
      showWindow();
      void scheduleBackendMigrations();
    });
    // Fallback: show window after 5s even if events don't fire (e.g. loadURL failure)
    setTimeout(showWindow, 5000);
  } else if (process.platform === 'darwin' && app.dock) {
    void app.dock.hide();
  }

  initMainAdapterWithWindow(mainWindow);
  bindMainWindowReferences(mainWindow);

  setupApplicationMenu();

  setupZoomForWindow(mainWindow);
  registerWindowMaximizeListeners(mainWindow);
  attachWindowBoundsPersistence(mainWindow, (bounds) => ProcessConfig.set('window.bounds', bounds));

  // Initialize auto-updater service (skip when disabled via env, e.g. E2E / CI)
  // 初始化自动更新服务（通过环境变量禁用时跳过，例如 E2E / CI 场景）
  const isCiRuntime = process.env.CI === 'true' || process.env.CI === '1' || process.env.GITHUB_ACTIONS === 'true';
  const disableAutoUpdater =
    process.env.AIONUI_DISABLE_AUTO_UPDATE === '1' || process.env.AIONUI_E2E_TEST === '1' || isCiRuntime;
  if (!disableAutoUpdater) {
    Promise.all([import('./process/services/autoUpdaterService'), import('./process/bridge/updateBridge')])
      .then(([{ autoUpdaterService, scheduleUpdateChecks }, { createAutoUpdateStatusBroadcast }]) => {
        if (mainWindow.isDestroyed()) return;
        // Create status broadcast callback that emits via ipcBridge (pure emitter, no window binding)
        const statusBroadcast = createAutoUpdateStatusBroadcast();
        autoUpdaterService.initialize(statusBroadcast);
        let updateCleanupStarted = false;
        let retireStoppedCore: (() => void) | undefined;
        autoUpdaterService.setInstallGuard(async () => {
          const mediaEndpoint = mediaServiceProcess?.updateEndpoint;
          if (backendManager.status !== 'running' || !mediaEndpoint) return null;
          const coreEndpoint = `http://127.0.0.1:${backendManager.port}`;
          let mediaChildExited = false;
          let retireMediaEndpoint: ((endpoint: string) => void) | undefined;
          const resumeMediaRecovery = mediaServiceProcess?.pauseRecovery(() => {
            mediaChildExited = true;
            retireMediaEndpoint?.(mediaEndpoint);
          });
          let mediaLeaseReleased = false;
          const restoreMediaRecovery = () => {
            if (mediaLeaseReleased && !updateCleanupStarted) resumeMediaRecovery?.();
          };
          const lease = await acquireUpdateInstallLease(
            [coreEndpoint, mediaEndpoint],
            updateControlToken,
            fetch,
            () => {
              mediaLeaseReleased = true;
              restoreMediaRecovery();
            },
            (retireEndpoint) => {
              retireMediaEndpoint = retireEndpoint;
              if (mediaChildExited) retireEndpoint(mediaEndpoint);
            }
          );
          if (!lease) return null;
          const contentLease = contentRuntime?.service.tryAcquireUpdateLease();
          if (!contentLease) {
            await lease.release();
            return null;
          }
          retireStoppedCore = () => lease.retireEndpoint(coreEndpoint);
          return {
            release: async () => {
              try {
                if (updateCleanupStarted) {
                  const { getDataPath } = await import('./process/utils/utils');
                  const { getSystemDir } = await import('./process/utils/initStorage');
                  const sysDir = getSystemDir();
                  await backendManager.stop();
                  retireStoppedCore?.();
                  await contentRuntime?.stop();
                  contentRuntime = await createContentRuntime(
                    app.isPackaged
                      ? path.join(process.resourcesPath, 'content-catalog')
                      : path.resolve(__dirname, '../content-catalog'),
                    getDataPath(),
                    app.getVersion()
                  );
                  backendManager.configureContentHost(contentRuntime.host);
                  const port = await backendManager.start(
                    getDataPath(),
                    sysDir.logDir,
                    {
                      cacheDir: sysDir.cacheDir,
                      workDir: sysDir.workDir,
                      logDir: sysDir.logDir,
                    },
                    { allowPendingOnHealthTimeout: false }
                  );
                  markBackendReady(port, 'backendManager.updateInstallRecovery');
                  await mediaServiceProcess?.setBackendPort(port);
                  updateCleanupStarted = false;
                  restoreMediaRecovery();
                }
              } catch (error) {
                markBackendStartupFailed(error);
                console.error('[OpenH3] Failed to restore services after update handoff failure');
              } finally {
                retireStoppedCore = undefined;
                contentLease.release();
                await lease.release();
              }
            },
          };
        });
        autoUpdaterService.setBeforeQuitAndInstall(async () => {
          updateCleanupStarted = true;
          await backendManager.stop();
          retireStoppedCore?.();
          await contentRuntime?.stop();
        });
        if (!process.env.IS_DISCONTINUED_BUILD) {
          const stopUpdateChecks = scheduleUpdateChecks(() => {
            void autoUpdaterService.runAutomaticUpdateCheck();
          });
          mainWindow.once('closed', stopUpdateChecks);
        }
      })
      .catch((error) => {
        console.error('[App] Failed to initialize autoUpdaterService:', error);
      });
  } else {
    console.log('[OpenH3] Auto-updater disabled via env/CI guard');
  }

  // Load the renderer: dev server URL in development, built HTML file in production
  const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
  const fallbackFile = path.join(__dirname, '../renderer/index.html');

  if (!app.isPackaged && rendererUrl) {
    console.log(`[OpenH3] Loading renderer URL: ${rendererUrl}`);
    mainWindow.loadURL(rendererUrl).catch((error) => {
      console.error('[OpenH3] loadURL failed, falling back to file:', error.message || error);
      mainWindow.loadFile(fallbackFile).catch((e2) => {
        console.error('[OpenH3] loadFile fallback also failed:', e2.message || e2);
      });
    });
  } else {
    console.log(`[OpenH3] Loading renderer file: ${fallbackFile}`);
    mainWindow.loadFile(fallbackFile).catch((error) => {
      console.error('[OpenH3] loadFile failed:', error.message || error);
    });
  }

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    console.error('[OpenH3] did-fail-load:', { errorCode, errorDescription, validatedURL, isMainFrame });
  });

  // Recovery policy for renderer crashes: reload with backoff for ordinary
  // crashes, escalate to a throttled app relaunch when the renderer cannot
  // launch at all (e.g. app files replaced by an update while running).
  // An unconditional immediate reload here caused a ~50/s crash storm on
  // `launch-failed` (Sentry AIONUI-DESKTOP-A).
  const rendererRecovery = createRendererRecoveryPolicy();

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[OpenH3] render-process-gone:', details);
    if (mainWindow.isDestroyed()) return;

    const action = rendererRecovery.onCrash(details.reason);

    if (action.kind === 'relaunch') {
      console.warn(`[OpenH3] renderer cannot be recovered in-place (reason=${details.reason}); relaunching app`);
      app.relaunch();
      app.exit(0);
      return;
    }

    if (action.kind === 'give-up') {
      console.error(`[OpenH3] renderer recovery exhausted (reason=${details.reason}); not retrying`);
      return;
    }

    // The isDestroyed() guard in adapter/main.ts prevents further sends
    // to the dead webContents while the reload is in progress.
    const reload = () => {
      if (mainWindow.isDestroyed()) return;
      console.log('[OpenH3] Attempting to recover from renderer crash by reloading...');

      if (!app.isPackaged && rendererUrl) {
        mainWindow.loadURL(rendererUrl).catch((error) => {
          console.error('[OpenH3] Recovery loadURL failed:', error.message || error);
        });
      } else {
        mainWindow.loadFile(fallbackFile).catch((error) => {
          console.error('[OpenH3] Recovery loadFile failed:', error.message || error);
        });
      }
    };

    if (action.delayMs === 0) {
      reload();
    } else {
      setTimeout(reload, action.delayMs);
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
    console.warn('[OpenH3] Renderer became unresponsive');
  });

  mainWindow.on('closed', () => {
    console.log('[OpenH3] Main window closed');
  });

  // DevTools is no longer auto-opened at startup.
  // Use the DevTools toggle in Settings > System (dev mode only) to open it.

  // Listen to DevTools state changes and notify Renderer
  mainWindow.webContents.on('devtools-opened', () => {
    ipcBridge.application.devToolsStateChanged.emit({ isOpen: true });
  });

  mainWindow.webContents.on('devtools-closed', () => {
    ipcBridge.application.devToolsStateChanged.emit({ isOpen: false });
  });

  // 关闭拦截：当启用"关闭到托盘"时，隐藏窗口而非关闭
  // Close interception: hide window instead of closing when "close to tray" is enabled
  mainWindow.on('close', (event) => {
    if (mainWindow.isDestroyed()) return;
    if (getCloseToTrayEnabled() && !getIsQuitting()) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
};

const handleAppReady = async (): Promise<void> => {
  const t0 = performance.now();
  const mark = (label: string) => console.log(`[OpenH3:ready] ${label} +${Math.round(performance.now() - t0)}ms`);
  mark('start');

  if (!app.isPackaged) {
    try {
      const { default: installExtension, REACT_DEVELOPER_TOOLS } = await import('electron-devtools-installer');
      await installExtension(REACT_DEVELOPER_TOOLS);
      console.log('[DevTools] React Developer Tools installed');
    } catch (e) {
      console.warn('[DevTools] Failed to install React DevTools:', e);
    }
  }

  // CLI mode: print app version and exit immediately (used by CI smoke tests)
  if (isVersionMode) {
    console.log(app.getVersion());
    app.exit(0);
    return;
  }

  // Set dock icon in development mode on macOS
  // In production, the icon is set via forge.config.ts packagerConfig.icon
  if (process.platform === 'darwin' && !app.isPackaged && app.dock) {
    try {
      const iconPath = path.join(process.cwd(), 'resources', 'app.png');
      if (fs.existsSync(iconPath)) {
        const icon = nativeImage.createFromPath(iconPath);
        if (!icon.isEmpty()) {
          app.dock.setIcon(icon);
        }
      }
    } catch {
      // Ignore dock icon errors in development
    }
  }

  setSentryDeviceId();

  // Allow the renderer's Local Font Access queries (window.queryLocalFonts),
  // used by the appearance font picker to enumerate installed fonts. Electron 37
  // surfaces the 'local-fonts' permission as 'unknown' and denies it when no
  // request handler is installed. Grant it here; other permissions are granted
  // too so installing this handler preserves Electron's default-grant behaviour
  // and regresses no capability the app already relies on. Runs once, before any
  // window is created.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(true);
  });

  try {
    await initializeProcess();
    rendererInitialLanguage = ProcessConfig.getSync('language') ?? null;
    mark('initializeProcess');
  } catch (error) {
    console.error('Failed to initialize process:', error);
    app.exit(1);
    return;
  }

  /**
   * 启动单目标 CDP 通道，并把端口/口令写进自己的 env。
   *
   * ⚠️ 必须在 startBackendOrExit() 之前 —— 这是硬顺序，不是风格问题。
   *
   * 两个值靠进程继承链传给 Agent：aioncore 是本进程的子进程，内置浏览器 MCP 又是
   * aioncore 的子进程，所以不用落库、不用写配置。但继承是「spawn 那一刻的快照」：
   * backend-launcher 用 `{ ...process.env }` spawn aioncore，此后我们再改 process.env
   * 对已经起来的 aioncore 毫无影响。一旦这段挪到 backend 启动之后，aioncore 继承到的
   * 口令就是 undefined，浏览器 MCP 读不到凭证直接 exit(1)，「Agent 可控」这条链就断在
   * 最后一环 —— 而手动浏览、标签、前进后退全都正常，故障看起来跟浏览器无关，极难排查。
   *
   * 这里只起一个 node http/ws 服务，不碰 Electron 的 app.ready 相关能力，
   * 附加目标是后续渲染进程通过 IPC 报上来的，所以放在这个位置是安全的。
   *
   * Start the single-target CDP bridge and publish port/token into our own env.
   *
   * ⚠️ MUST run before startBackendOrExit(). This ordering is a hard requirement, not
   * style. Both values reach the agent by process inheritance (aioncore is our child; the
   * in-app browser MCP is aioncore's child), so neither is persisted. But inheritance is a
   * snapshot taken at spawn time: backend-launcher spawns aioncore with
   * `{ ...process.env }`, and any later mutation of our process.env is invisible to the
   * already-running aioncore. Move this block after backend startup and aioncore inherits
   * an undefined token, so the browser MCP exits(1) for want of credentials and agent
   * control silently breaks at the last hop — while manual browsing, tabs and history all
   * keep working, making the failure look unrelated to the browser and very hard to trace.
   *
   * Safe this early: it only starts a node http/ws server and touches no app.ready-gated
   * Electron API. The attach target arrives later over IPC from the renderer.
   */
  const { cdpStartupEnabled, setActiveCdpPort } = await import('./process/utils/configureChromium');
  if (cdpStartupEnabled) {
    try {
      const { startCdpBridge } = await import('./process/resources/builtinMcp/cdpBridge');
      const { setCdpBridgeHandle } = await import('./process/utils/cdpBridgeRegistry');
      const bridge = await startCdpBridge();
      setCdpBridgeHandle(bridge);
      /**
       * 回填真实端口，让设置页显示的是「连得上的地址」。
       * 以前这里显示的是 9230 段那个预留号，而通道走 listen(0) —— 用户照着复制的
       * MCP 配置根本连不上。
       *
       * Backfill the real port so the settings page shows a reachable address. It used to
       * display the reserved 9230-range number while the bridge listened on listen(0), so
       * any MCP config the user copied from there could never connect.
       */
      setActiveCdpPort(bridge.port);
      process.env.OPENH3_CDP_ACTIVE_PORT = String(bridge.port);
      process.env.OPENH3_CDP_BRIDGE_TOKEN = bridge.token;
      process.env.AIONUI_CDP_ACTIVE_PORT = String(bridge.port);
      process.env.AIONUI_CDP_BRIDGE_TOKEN = bridge.token;
      console.log(`[CDP] Single-target bridge listening on 127.0.0.1:${bridge.port} (token required)`);
      app.once('will-quit', () => {
        void bridge.close();
        setCdpBridgeHandle(null);
        setActiveCdpPort(null);
      });
      mark('cdpBridge');
    } catch (error) {
      /**
       * 通道起不来就不设 env。MCP 读不到端口/口令会自行退出（见 browserServer.ts），
       * 绝不会退回去自己开一个独立 Chrome —— 那正是我们要消灭的行为。
       *
       * If the bridge fails to start we leave the env unset. The MCP exits when it cannot
       * read port/token (see browserServer.ts) and never falls back to spawning its own
       * separate Chrome — the exact behaviour we are eliminating.
       */
      console.error('[CDP] Failed to start single-target bridge; agent browser control stays off.', error);
    }
  }

  // Use a single port for Core, the media child and the renderer. A failed
  // media listener must not prevent unrelated chat sessions from starting.
  let ownedMediaPort: number | undefined;
  if (!isWebUIMode && !isRemoteMode) {
    try {
      ownedMediaPort = await selectMediaPort(findAvailablePort);
      backendManager.configureDesktopMedia(
        ownedMediaPort,
        mediaIdentity.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      );
    } catch (error) {
      console.error('[OpenH3] Unable to select a local media port', error);
    }
  }

  const debugBackendStartupFailure = resolveDebugBackendStartupFailure();
  if (debugBackendStartupFailure) {
    applyDebugBackendStartupFailure(debugBackendStartupFailure);
    mark(`debugBackendStartupFailure:${debugBackendStartupFailure.reason}`);
  } else {
    // Start aioncore only after initializeProcess(). initStorage may open
    // the legacy Electron SQLite catalog for a one-shot v26 migration and must
    // close it before the backend touches the same file.
    const backendStartup = await startBackendOrExit({
      startBackend: async () => {
        const { resolveMediaBinary } = await import('./process/services/media/mediaBinary');
        const ffmpegPath = resolveMediaBinary('ffmpeg');
        const ffprobePath = resolveMediaBinary('ffprobe');
        process.env.OPENH3_FFMPEG_PATH = ffmpegPath;
        process.env.OPENH3_FFPROBE_PATH = ffprobePath;
        process.env.AIONUI_FFMPEG_PATH = ffmpegPath;
        process.env.AIONUI_FFPROBE_PATH = ffprobePath;
        assertStartupArchitectureCompatible({
          arch: process.arch,
          isPackaged: app.isPackaged,
          platform: process.platform,
        });
        const { getDataPath } = await import('./process/utils/utils');
        const { getSystemDir } = await import('./process/utils/initStorage');
        const sysDir = getSystemDir();
        if (!contentRuntime) {
          contentRuntime = await createContentRuntime(
            app.isPackaged
              ? path.join(process.resourcesPath, 'content-catalog')
              : path.resolve(__dirname, '../content-catalog'),
            getDataPath(),
            app.getVersion()
          );
          backendManager.configureContentHost(contentRuntime.host);
        }
        return backendManager.start(
          getDataPath(),
          sysDir.logDir,
          {
            cacheDir: sysDir.cacheDir,
            workDir: sysDir.workDir,
            logDir: sysDir.logDir,
          },
          {
            allowPendingOnHealthTimeout: !(isWebUIMode || isResetPasswordMode),
            onHealthTimeout: async (error) => {
              markBackendStartupFailed(error);
              // Hard rule: while the process is still alive, a health timeout is a
              // recoverable "still starting" state — never auto-report to Sentry
              // or escalate to a fatal dialog. Only genuinely abnormal shapes that
              // fall through to a non-pending reason are captured.
              if (backendStartupFailureInfo?.reason === 'backend_startup_pending_slow') {
                return;
              }
              await captureBackendStartupFailure(error);
            },
            onPendingExit: async (error) => {
              markBackendStartupFailed(error);
              await captureBackendStartupFailure(error);
            },
            onReady: (backendPort) => {
              markBackendReady(backendPort, 'backendManager.lateReady');
            },
          }
        );
      },
      onStarted: (backendPort) => {
        exposeBackendPort(backendPort);
        if (backendManager.status === 'running') {
          markBackendReady(backendPort, 'backendManager.start');
          return;
        }
        mark(`backendManager.start pending health (port=${backendPort})`);
      },
      captureFailure: async (error) => {
        markBackendStartupFailed(error);
        await captureBackendStartupFailure(error);
      },
      exitApp: (code) => app.exit(code),
      exitOnFailure: isWebUIMode || isResetPasswordMode,
      logError: console.error,
    });
    if (!backendStartup.ok) {
      if (isWebUIMode || isResetPasswordMode) {
        return;
      }
    }

    // One-shot WebUI admin credential migration. Must run after the backend is
    // up (__backendPort set) and before any mode branch below that might log the
    // user in. Swallows its own errors; the next boot retries.
    const bootBackendPort = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
    if (backendStartedOk && bootBackendPort) {
      await ensureAdminUserOnce(bootBackendPort);
      // This bootstrap uses direct HTTP only, so it can precede the renderer's
      // first cached provider query. Legacy BroadcastChannel migrations stay deferred.
      try {
        const { provisionVideoProvider, DEFAULT_VIDEO_GATEWAY_URL } =
          await import('./process/utils/videoProviderPreset');
        const { httpRequest } = await import('./common/adapter/httpBridge');
        await provisionVideoProvider(httpRequest, DEFAULT_VIDEO_GATEWAY_URL);
      } catch {
        console.warn('[OpenH3] Early video provider initialization incomplete');
      }
    }
  }

  // The media child must inherit the actual Core port for observed session approval.
  try {
    const { getDataPath } = await import('./process/utils/utils');
    const bundledScript = app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'out', 'main', 'media-service.js')
      : path.join(__dirname, 'media-service.js');
    const scriptPath = fs.existsSync(bundledScript)
      ? bundledScript
      : path.join(process.cwd(), 'scripts', 'media-service.ts');
    if (fs.existsSync(scriptPath)) {
      const isTypeScript = scriptPath.endsWith('.ts');
      const command = isTypeScript ? process.execPath : process.execPath;
      const args = isTypeScript
        ? [path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), scriptPath]
        : [scriptPath];
      mediaServiceProcess = new MediaServiceProcess({
        accountMediaPrivateKey: mediaIdentity.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
        port: ownedMediaPort,
        accountMediaCapability: createHash('sha256')
          .update('openh3:media:v1\0' + cloudCapability)
          .digest('hex'),
        scriptPath: isTypeScript ? args[1] : scriptPath,
        dataDir: getDataPath(),
        backendPort: (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort,
        command,
        ...(isTypeScript
          ? {
              spawnProcess: (file, _ignored, options) => {
                const { spawn } = require('node:child_process') as typeof import('node:child_process');
                return spawn(file, args, options);
              },
            }
          : {}),
      });
      await mediaServiceProcess.start();
      mark('mediaService');
    } else {
      console.warn('[OpenH3] Media service bundle is unavailable; video jobs remain disabled.');
    }
  } catch (error) {
    console.error('[OpenH3] Failed to start media service; video jobs remain disabled:', error);
  }

  // One-shot backend migrations are deferred until after the renderer finishes
  // loading. Some migration steps (ConfigStorage.get, ipcBridge.listProviders)
  // route through the renderer via BroadcastChannel; running them here would
  // deadlock because the renderer does not exist yet. See scheduleBackendMigrations().

  try {
    initializeZoomFactor(await ProcessConfig.get('ui.zoomFactor'));
    mark('initializeZoomFactor');
  } catch (error) {
    console.error('[OpenH3] Failed to restore zoom factor:', error);
    initializeZoomFactor(undefined);
  }

  try {
    loadSavedWindowBounds(await ProcessConfig.get('window.bounds'));
    mark('restoreWindowBounds');
  } catch (error) {
    console.error('[OpenH3] Failed to restore window bounds:', error);
    loadSavedWindowBounds(undefined);
  }

  if (isResetPasswordMode) {
    // Handle password reset without creating window
    try {
      const { resetPasswordCLI, resolveResetPasswordUsername } = await import('./process/utils/resetPasswordCLI');
      const username = resolveResetPasswordUsername(process.argv);

      await resetPasswordCLI(username);

      app.quit();
    } catch {
      app.exit(1);
    }
  } else if (isWebUIMode) {
    const userConfigInfo = loadUserWebUIConfig();
    if (userConfigInfo.exists && userConfigInfo.path) {
      // Config file loaded from user directory
    }
    const resolvedPort = resolveWebUIPort(userConfigInfo.config, getSwitchValue);
    const allowRemote = resolveRemoteAccess(userConfigInfo.config, isRemoteMode);
    try {
      // Inside Electron (`AionUi --webui` or packaged `openh3-web` mode that
      // launches via the Electron shell), reuse the desktop app's data-dir so
      // that conversations / cron jobs created in any path show up everywhere.
      // Matches the desktop IPC path at line 493 above.
      const { getDataPath } = await import('./process/utils/utils');
      const { getSystemDir } = await import('./process/utils/initStorage');
      const sysDirWebUI = getSystemDir();
      // M6: Switch to @openh3/web-host
      const handle = await startWebHost({
        app: {
          version: app.getVersion(),
          isPackaged: app.isPackaged,
          resourcesPath: app.getAppPath(),
          // Same reason as dataDir below: webui.config.json must live next to
          // the DB under the CLI-safe symlink path, so every password-change
          // entry point (CLI --resetpass, settings-toggle IPC, browser login)
          // reads the same file.
          userDataPath: getDataPath(),
        },
        staticDir: path.join(__dirname, '../renderer'),
        port: resolvedPort,
        allowRemote,
        dataDir: getDataPath(),
        logDir: sysDirWebUI.logDir,
        // Expose the same AIONUI_{CACHE,WORK,LOG}_DIR env the desktop IPC path
        // passes at line 493, so /api/system/info reports the symlink workDir
        // instead of the path-with-spaces userData root.
        dirs: {
          cacheDir: sysDirWebUI.cacheDir,
          workDir: sysDirWebUI.workDir,
          logDir: sysDirWebUI.logDir,
        },
        backend: {
          kind: 'useExistingBackend',
          port: (() => {
            // Reuse the backend already spawned by backendManager.start() above.
            // Spawning a second backend here would race the first on SQLite.
            const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
            if (!port) {
              throw new Error('[WebUI] Cannot start: aioncore is not running (globalThis.__backendPort unset)');
            }
            return port;
          })(),
        },
      });
      console.log(`[WebUI] Headless server started (port=${handle.port}, backendPort=${handle.backendPort})`);
    } catch (err) {
      console.error(`[WebUI] Failed to start server on port ${resolvedPort}:`, err);
      app.exit(1);
      return;
    }

    // Keep the process alive in WebUI mode by preventing default quit behavior.
    // On Linux headless (systemd), Electron may attempt to quit when no windows exist.
    app.on('will-quit', (event) => {
      // Only prevent quit if this is an unexpected exit (server still running).
      // Explicit app.exit() calls bypass will-quit, so they are unaffected.
      if (!isExplicitQuit) {
        event.preventDefault();
        console.warn('[WebUI] Prevented unexpected quit — server is still running');
      }
    });
  } else {
    // 初始化关闭到托盘设置 / Initialize close-to-tray setting
    if (isE2ETestMode) {
      setCloseToTrayEnabled(false);
      destroyTray();
    } else {
      try {
        const savedCloseToTray = await readCloseToTraySetting();
        setCloseToTrayEnabled(savedCloseToTray);
        if (getCloseToTrayEnabled()) {
          createOrUpdateTray();
        }
      } catch {
        // Ignore storage read errors, default to false
      }
    }

    const showMainWindowOnReady = !(wasLaunchedAtLogin() && getCloseToTrayEnabled());

    createWindow({ showOnReady: showMainWindowOnReady });
    appReadyDone = true;
    mark('createWindow');

    // Initialize desktop pet (delayed to not block main window)
    setTimeout(() => {
      void (async () => {
        try {
          const petEnabled = await ProcessConfig.get('pet.enabled');
          if (petEnabled === true) {
            // Read pet sub-settings before creating the pet so flags are honored
            // on the first createPetWindow() call (which is sync).
            const confirmEnabled = (await ProcessConfig.get('pet.confirmEnabled')) ?? true;
            const { createPetWindow, setPetConfirmEnabled } = await import('./process/pet/petManager');
            setPetConfirmEnabled(confirmEnabled);
            createPetWindow();
          }
        } catch (error) {
          console.error('[Pet] Failed to initialize:', error);
        }
      })();
    }, 3000);

    // 读取语言设置并初始化主进程 i18n，然后刷新托盘菜单
    // Read language setting and initialize main process i18n, then refresh tray menu
    try {
      const savedLanguage = await ProcessConfig.get('language');
      await setInitialLanguage(savedLanguage);
      // After language is set, refresh tray menu if it exists
      await refreshTrayMenu();
    } catch (error) {
      console.error('[index] Failed to initialize i18n language:', error);
    }

    // 监听语言变更，刷新托盘菜单文案 / Listen for language changes to refresh tray menu labels
    onLanguageChanged(() => {
      void refreshTrayMenu();
    });

    if (!isE2ETestMode) {
      // 窗口创建后异步恢复 WebUI，不阻塞 UI / Restore WebUI async after window creation, non-blocking
      restoreDesktopWebUIFromPreferences().catch((error) => {
        console.error('[WebUI] Failed to auto-restore:', error);
      });
    }

    // Flush pending deep-link URL (received before window was ready)
    const pendingUrl = getPendingDeepLinkUrl();
    if (pendingUrl) {
      clearPendingDeepLinkUrl();
      mainWindow.webContents.once('did-finish-load', () => {
        handleDeepLinkUrl(pendingUrl);
      });
    }
  }
};

// ============ Protocol Registration ============
// Isolated acceptance builds must not replace the user's desktop link handlers.
if (!isE2ETestMode) {
  for (const scheme of [PROTOCOL_SCHEME, LEGACY_PROTOCOL_SCHEME]) {
    if (process.defaultApp) {
      app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(scheme);
    }
  }
}

// macOS: handle OpenH3 URLs via the open-url event
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (deferLaunchDuringShutdown(url)) return;
  handleDeepLinkUrl(url);
  if (isWebUIMode || isResetPasswordMode || !app.isReady()) {
    return;
  }
  // Focus existing window so user sees the result
  showOrCreateMainWindow({ mainWindow, createWindow });
});

// 监听 GPU 子进程崩溃，连续多次后下次启动自动关闭硬件加速（参见 ELECTRON-9A / ELECTRON-9D）。
installGpuCrashHandler();

// Register the backend startup flow only when this process owns the single
// instance lock. A lock-losing instance must NOT spawn a competing aioncore
// backend — doing so races the first instance's aioncore over the same data
// directory and produced the "local data repair failed" false alarm
// (Sentry 135525166). Gating here (rather than at the top-level second-instance
// block) keeps it after handleAppReady is declared.
if (shouldRegisterBackendStartup(gotTheLock)) {
  void app
    .whenReady()
    .then(handleAppReady)
    .catch((error) => {
      // App initialization failed
      console.error('[OpenH3] App initialization failed:', error);
      app.quit();
    });
}

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  // 当关闭到托盘启用时，不退出应用 / Don't quit when close-to-tray is enabled
  if (getCloseToTrayEnabled()) {
    return;
  }
  // In WebUI mode, don't quit when windows are closed since we're running a web server
  if (!isWebUIMode && process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (deferLaunchDuringShutdown()) return;
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  // Skip if handleAppReady hasn't finished — it will create the window itself.
  if (!appReadyDone) return;
  if (!isWebUIMode && app.isReady()) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      // 从托盘恢复隐藏的窗口 / Restore hidden window from tray
      showAndFocusMainWindow(mainWindow);
      if (process.platform === 'darwin' && app.dock) {
        void app.dock.show();
      }
    } else {
      createWindow();
    }
  }
});

installQuitCleanup({
  onBeforeQuit: (handler) => app.on('before-quit', (event) => handler(event)),
  quitApp: () => app.quit(),
  setIsQuitting,
  markExplicitQuit: () => {
    isExplicitQuit = true;
    mediaServiceProcess?.beginShutdown();
  },
  destroyTray,
  disposeCronResumeListener: () => {
    disposeCronResumeListener?.();
    disposeCronResumeListener = null;
  },
  // Stop aioncore subprocess — backend shutdown kills all agent children
  // transitively (no separate frontend workerTaskManager remains).
  stopBackend: async () => {
    await backendManager.stop();
    await contentRuntime?.stop();
  },
  destroyPetWindow: async () => {
    const { destroyPetWindow } = await import('./process/pet/petManager');
    destroyPetWindow();
  },
  logInfo: console.log,
  logWarn: console.warn,
  logError: console.error,
});

app.on('will-quit', () => {
  mediaServiceProcess?.stop();
  console.log('[OpenH3] will-quit — all cleanup should be complete');
});

app.on('quit', (_event, exitCode) => {
  console.log(`[OpenH3] quit (exitCode=${exitCode})`);
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
