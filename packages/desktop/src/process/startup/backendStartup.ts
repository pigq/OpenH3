/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

type BackendStartupResult = { ok: true; port: number } | { ok: false };

type StartBackendOrExitOptions = {
  startBackend: () => Promise<number>;
  onStarted: (port: number) => void;
  captureFailure: (error: unknown) => Promise<void> | void;
  exitApp: (code: number) => void;
  exitOnFailure?: boolean;
  logError?: (message: string, error: unknown) => void;
};

function isBackendStartupCancelledError(error: unknown): boolean {
  return error instanceof Error && error.name === 'BackendStartupCancelledError';
}

/** Share startup work while allowing a later catalog request to retry incomplete migrations. */
export function createBackendMigrationReadiness(
  run: () => Promise<boolean>,
  recovery = {
    wait: (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now: (): number => Date.now(),
  }
): () => Promise<boolean> {
  let pending: Promise<boolean> | undefined;
  let retryAfter = 0;
  return () => {
    if (pending) return pending;
    if (recovery.now() < retryAfter) return Promise.resolve(false);
    pending = (async () => {
      for (const delay of [0, 100, 300]) {
        if (delay) await recovery.wait(delay);
        if (
          await Promise.resolve()
            .then(run)
            .catch(() => false)
        )
          return true;
      }
      retryAfter = recovery.now() + 1000;
      pending = undefined;
      return false;
    })();
    return pending;
  };
}

export async function startBackendOrExit(options: StartBackendOrExitOptions): Promise<BackendStartupResult> {
  try {
    const port = await options.startBackend();
    options.onStarted(port);
    return { ok: true, port };
  } catch (error) {
    if (isBackendStartupCancelledError(error)) {
      return { ok: false };
    }
    options.logError?.('[OpenH3] Failed to start OpenH3 Core:', error);
    await options.captureFailure(error);
    if (options.exitOnFailure ?? true) {
      options.exitApp(1);
    }
    return { ok: false };
  }
}
