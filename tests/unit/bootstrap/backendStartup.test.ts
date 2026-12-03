/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createBackendMigrationReadiness, startBackendOrExit } from '@/process/startup/backendStartup';

describe('backend migration readiness', () => {
  it('shares an in-flight attempt, retries incomplete startup and caches only a ready result', async () => {
    let finishFirst: (ready: boolean) => void = () => {};
    const first = new Promise<boolean>((resolve) => {
      finishFirst = resolve;
    });
    const run = vi.fn().mockReturnValueOnce(first).mockResolvedValue(true);
    const wait = createBackendMigrationReadiness(run, { wait: async () => {}, now: () => 0 });
    const attempt = wait();
    expect(wait()).toBe(attempt);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    finishFirst(false);
    await expect(attempt).resolves.toBe(true);
    await expect(wait()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('allows retry after a failed migration attempt without rejecting the startup wait', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('temporary backend failure')).mockResolvedValue(true);
    const wait = createBackendMigrationReadiness(run, { wait: async () => {}, now: () => 0 });
    await expect(wait()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('bounds persistent failures and shares a cooldown before a later natural retry', async () => {
    let now = 0;
    const run = vi.fn().mockResolvedValue(false);
    const pause = vi.fn(async () => {});
    const wait = createBackendMigrationReadiness(run, { wait: pause, now: () => now });
    await expect(wait()).resolves.toBe(false);
    await expect(wait()).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(3);
    expect(pause.mock.calls).toEqual([[100], [300]]);
    now = 1000;
    run.mockResolvedValue(true);
    await expect(wait()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('keeps a synchronous startup failure inside the shared recovery budget', async () => {
    const run = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('temporary startup hook failure');
      })
      .mockResolvedValue(true);
    const wait = createBackendMigrationReadiness(run, { wait: async () => {}, now: () => 0 });
    await expect(wait()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('startBackendOrExit', () => {
  it('registers the backend port when startup succeeds', async () => {
    const onStarted = vi.fn();
    const captureFailure = vi.fn();
    const exitApp = vi.fn();

    const result = await startBackendOrExit({
      startBackend: async () => 42123,
      onStarted,
      captureFailure,
      exitApp,
      logError: vi.fn(),
    });

    expect(result).toEqual({ ok: true, port: 42123 });
    expect(onStarted).toHaveBeenCalledWith(42123);
    expect(captureFailure).not.toHaveBeenCalled();
    expect(exitApp).not.toHaveBeenCalled();
  });

  it('captures startup failure and exits without registering a backend port by default', async () => {
    const error = new Error('aioncore failed to start within timeout');
    const calls: string[] = [];
    const onStarted = vi.fn();
    const captureFailure = vi.fn(async () => {
      calls.push('capture-start');
      await Promise.resolve();
      calls.push('capture-end');
    });
    const exitApp = vi.fn(() => {
      calls.push('exit');
    });
    const logError = vi.fn();

    const result = await startBackendOrExit({
      startBackend: async () => {
        throw error;
      },
      onStarted,
      captureFailure,
      exitApp,
      logError,
    });

    expect(result).toEqual({ ok: false });
    expect(logError).toHaveBeenCalledWith('[OpenH3] Failed to start OpenH3 Core:', error);
    expect(captureFailure).toHaveBeenCalledWith(error);
    expect(exitApp).toHaveBeenCalledWith(1);
    expect(calls).toEqual(['capture-start', 'capture-end', 'exit']);
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('captures startup failure without dialog or exit when exitOnFailure is disabled', async () => {
    const error = new Error('aioncore exited before health check passed');
    const onStarted = vi.fn();
    const captureFailure = vi.fn();
    const exitApp = vi.fn();
    const logError = vi.fn();

    const result = await startBackendOrExit({
      startBackend: async () => {
        throw error;
      },
      onStarted,
      captureFailure,
      exitApp,
      exitOnFailure: false,
      logError,
    });

    expect(result).toEqual({ ok: false });
    expect(logError).toHaveBeenCalledWith('[OpenH3] Failed to start OpenH3 Core:', error);
    expect(captureFailure).toHaveBeenCalledWith(error);
    expect(exitApp).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('does not capture or exit when backend startup is cancelled by shutdown', async () => {
    const error = new Error('aioncore startup cancelled');
    error.name = 'BackendStartupCancelledError';
    const onStarted = vi.fn();
    const captureFailure = vi.fn();
    const exitApp = vi.fn();
    const logError = vi.fn();

    const result = await startBackendOrExit({
      startBackend: async () => {
        throw error;
      },
      onStarted,
      captureFailure,
      exitApp,
      logError,
    });

    expect(result).toEqual({ ok: false });
    expect(logError).not.toHaveBeenCalled();
    expect(captureFailure).not.toHaveBeenCalled();
    expect(exitApp).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
  });
});
