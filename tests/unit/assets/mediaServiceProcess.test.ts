import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEDIA_SERVICE_LISTENING,
  MediaServiceProcess,
  mediaServiceCorsHeaders,
  selectMediaPort,
} from '@/process/services/media/MediaServiceProcess';
import * as accountChannel from '@/process/services/media/cloud/accountMediaChannel';
import type { MediaServiceProcessOptions } from '@/process/services/media/MediaServiceProcess';
import { acquireUpdateInstallLease } from '@/process/startup/updateInstallGuard';

describe('media service process', () => {
  it.each(['EADDRINUSE', 'EACCES'])(
    'selects one OS-assigned port when the default is unavailable (%s)',
    async (code) => {
      vi.stubEnv('OPENH3_MEDIA_PORT', undefined);
      vi.stubEnv('AIONUI_MEDIA_PORT', undefined);
      const find = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error(code), { code }))
        .mockResolvedValueOnce(40123);
      expect(await selectMediaPort(find)).toBe(40123);
      expect(find.mock.calls).toEqual([[33002], []]);
    }
  );

  it('respects the explicit port and only probes the default when there is no override', async () => {
    const find = vi.fn().mockResolvedValue(33002);
    vi.stubEnv('OPENH3_MEDIA_PORT', undefined);
    vi.stubEnv('AIONUI_MEDIA_PORT', '34001');
    expect(await selectMediaPort(find)).toBe(34001);
    vi.stubEnv('OPENH3_MEDIA_PORT', '34002');
    expect(await selectMediaPort(find)).toBe(34002);
    expect(find).not.toHaveBeenCalled();
    vi.stubEnv('OPENH3_MEDIA_PORT', undefined);
    vi.stubEnv('AIONUI_MEDIA_PORT', undefined);
    expect(await selectMediaPort(find)).toBe(33002);
    expect(find.mock.calls).toEqual([[33002]]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function supervisedFixture(overrides: Partial<MediaServiceProcessOptions> = {}, connected = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-service-supervisor-'));
    const scriptPath = path.join(root, 'media-service.js');
    fs.writeFileSync(scriptPath, '');
    const children: Array<
      EventEmitter & {
        pid: number;
        kill: ReturnType<typeof vi.fn>;
        stdin: EventEmitter & { writable: boolean; write: ReturnType<typeof vi.fn> };
      }
    > = [];
    const environments: NodeJS.ProcessEnv[] = [];
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const spawnProcess = vi.fn((_command, _args, options) => {
      const child = Object.assign(new EventEmitter(), {
        connected,
        pid: 1000 + children.length,
        kill: vi.fn(),
        stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn() }),
      });
      children.push(child);
      environments.push(options.env);
      return child as unknown as ChildProcess;
    });
    const manager = new MediaServiceProcess({
      scriptPath,
      dataDir: root,
      backendPort: 13422,
      sleep: async () => undefined,
      spawnProcess,
      fetchImpl,
      ...overrides,
    });
    return { root, manager, children, environments, fetchImpl, spawnProcess };
  }

  it('uses a listening hint to advance a pending poll while still requiring authenticated readiness', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture({}, true);
    const { manager, children, fetchImpl } = fixture;
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fetchImpl.mockResolvedValueOnce(new Response('{}'));
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 }));
    try {
      const pending = manager.start();
      await vi.advanceTimersByTimeAsync(250);
      expect(fixture.spawnProcess.mock.calls[0][2].stdio[3]).toBe('ipc');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      children[0].emit('message', 'unrelated');
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      children[0].emit('message', MEDIA_SERVICE_LISTENING);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(manager.updateEndpoint).toBeNull();
      // If the child emits nothing else, the normal polling path must still work.
      await vi.advanceTimersByTimeAsync(250);
      await pending;
      expect(fetchImpl).toHaveBeenCalledTimes(5);
      expect(manager.updateEndpoint).not.toBeNull();
      expect(children[0].listenerCount('message')).toBe(0);
    } finally {
      manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('restarts an unexpectedly exited owned media child with the same identity and current Core port', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    try {
      await fixture.manager.start();
      fixture.children[0].emit('exit', 1, null);
      expect(fixture.manager.updateEndpoint).toBeNull();
      await fixture.manager.setBackendPort(13423);
      await vi.advanceTimersByTimeAsync(500);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(2);
      expect(fixture.manager.updateEndpoint).toBe('http://127.0.0.1:33002');
      expect(fixture.environments[1].OPENH3_MEDIA_UI_TOKEN).toBe(fixture.environments[0].OPENH3_MEDIA_UI_TOKEN);
      expect(fixture.environments[1].OPENH3_DATA_DIR).toBe(fixture.environments[0].OPENH3_DATA_DIR);
      expect(fixture.environments[1].OPENH3_MEDIA_BACKEND_PORT).toBe('13423');
      expect(
        fixture.fetchImpl.mock.calls.every(([url]) => /\/health$|\/api\/comfy\/runtime-context$/.test(String(url)))
      ).toBe(true);
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('keeps concurrent startup callers pending until the same authenticated child is ready', async () => {
    const fixture = supervisedFixture();
    let releaseHealth: (() => void) | undefined;
    const health = new Promise<void>((resolve) => {
      releaseHealth = resolve;
    });
    fixture.fetchImpl.mockImplementation(async () => {
      await health;
      return new Response('{}');
    });
    let secondResolved = false;
    try {
      const first = fixture.manager.start();
      const second = fixture.manager.start().then(() => {
        secondResolved = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(secondResolved).toBe(false);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(1);
      releaseHealth?.();
      await Promise.all([first, second]);
      expect(fixture.manager.updateEndpoint).not.toBeNull();
    } finally {
      releaseHealth?.();
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('bounds rapid crash recovery and never resurrects a service after intentional stop', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    try {
      await fixture.manager.start();
      for (const [index, delay] of [500, 1500, 5000].entries()) {
        fixture.children[index].emit('exit', 1, null);
        await vi.advanceTimersByTimeAsync(delay);
        expect(fixture.spawnProcess).toHaveBeenCalledTimes(index + 2);
      }
      fixture.children[3].emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(4);
      expect(fixture.manager.updateEndpoint).toBeNull();
      fixture.manager.stop();
      fixture.children[3].emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(4);
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('cancels a scheduled restart when shutdown stops the service', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    try {
      await fixture.manager.start();
      fixture.children[0].emit('exit', 1, null);
      fixture.manager.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fixture.spawnProcess).toHaveBeenCalledOnce();
      expect(fixture.manager.updateEndpoint).toBeNull();
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('handles spawn error without exit and ignores a late exit from the replaced child', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    try {
      await fixture.manager.start();
      fixture.children[0].emit('error', new Error('spawn failure'));
      await vi.advanceTimersByTimeAsync(500);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(2);
      fixture.children[0].emit('exit', 1, null);
      expect(fixture.manager.updateEndpoint).not.toBeNull();
      await vi.advanceTimersByTimeAsync(5000);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(2);
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('does not spawn when a recovery lease pauses a queued startup microtask', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    try {
      const pending = fixture.manager.start();
      const failed = expect(pending).rejects.toThrow('MEDIA_SERVICE_RECOVERY_PAUSED');
      const resume = fixture.manager.pauseRecovery();
      await failed;
      expect(fixture.spawnProcess).not.toHaveBeenCalled();
      await expect(fixture.manager.start()).rejects.toThrow('MEDIA_SERVICE_RECOVERY_PAUSED');
      resume();
      await vi.advanceTimersByTimeAsync(500);
      expect(fixture.spawnProcess).toHaveBeenCalledOnce();
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('cleans only its newly spawned child when initial private pipe setup throws', async () => {
    vi.useFakeTimers();
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const child = Object.assign(new EventEmitter(), {
      pid: 1234,
      kill: vi.fn(),
      stdin: Object.assign(new EventEmitter(), {
        writable: true,
        write: () => {
          throw new Error('closed pipe');
        },
      }),
    });
    const fixture = supervisedFixture({
      accountMediaPrivateKey: key,
      accountMediaCapability: 'a'.repeat(64),
      spawnProcess: () => child as unknown as ChildProcess,
    });
    try {
      await expect(fixture.manager.start()).rejects.toThrow('closed pipe');
      expect(child.kill).toHaveBeenCalledOnce();
      expect(fixture.manager.updateEndpoint).toBeNull();
      fixture.manager.beginShutdown();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('resets the recovery budget only after a stable healthy child', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    try {
      await fixture.manager.start();
      for (const [index, delay] of [500, 1500, 5000].entries()) {
        fixture.children[index].emit('exit', 1, null);
        await vi.advanceTimersByTimeAsync(delay);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      fixture.children[3].emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(500);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(5);
      expect(fixture.manager.updateEndpoint).not.toBeNull();
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('pauses recovery for update leases and never resumes it after the quit decision', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    try {
      await fixture.manager.start();
      const resume = fixture.manager.pauseRecovery();
      fixture.children[0].emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fixture.spawnProcess).toHaveBeenCalledOnce();
      resume();
      resume();
      await vi.advanceTimersByTimeAsync(500);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(2);
      const resumeAfterQuit = fixture.manager.pauseRecovery();
      fixture.manager.beginShutdown();
      expect(fixture.children[1].kill).not.toHaveBeenCalled();
      fixture.children[1].emit('exit', 0, null);
      resumeAfterQuit();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fixture.spawnProcess).toHaveBeenCalledTimes(2);
      await expect(fixture.manager.start()).rejects.toThrow('MEDIA_SERVICE_STOPPING');
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it.each(['core-admission', 'media-admission', 'held-lease', 'lease-release'])(
    'retires only a confirmed stopped media child during %s and resumes recovery',
    async (phase) => {
      vi.useFakeTimers();
      const fixture = supervisedFixture();
      let mediaStopped = false;
      let retireEndpoint: ((endpoint: string) => void) | undefined;
      const coreEndpoint = 'http://127.0.0.1:13422';
      const mediaEndpoint = 'http://127.0.0.1:33002';
      let reachable = phase === 'held-lease' || phase === 'lease-release';
      const released = vi.fn();
      const leaseFetch = vi.fn<typeof fetch>(async (url, options) => {
        const duringAdmission =
          options?.method === 'POST' &&
          ((phase === 'core-admission' && String(url).startsWith(coreEndpoint)) ||
            (phase === 'media-admission' && String(url).startsWith(mediaEndpoint)));
        const duringRelease =
          phase === 'lease-release' && options?.method === 'DELETE' && String(url).startsWith(mediaEndpoint);
        if (duringAdmission || duringRelease) {
          fixture.children[0].emit('exit', 1, null);
          if (String(url).startsWith(mediaEndpoint)) throw new Error('confirmed media child exited');
          return new Response(JSON.stringify({ idle: true }));
        }
        if (String(url).startsWith(mediaEndpoint) && !reachable) throw new Error('media listener unavailable');
        return new Response(JSON.stringify({ idle: true }));
      });
      try {
        await fixture.manager.start();
        const resume = fixture.manager.pauseRecovery(() => {
          mediaStopped = true;
          retireEndpoint?.(mediaEndpoint);
        });
        const lease = await acquireUpdateInstallLease(
          [coreEndpoint, mediaEndpoint],
          'owned-dead-media-token',
          leaseFetch,
          () => {
            released();
            resume();
          },
          (retire) => {
            retireEndpoint = retire;
            if (mediaStopped) retire(mediaEndpoint);
          }
        );
        if (phase === 'held-lease' || phase === 'lease-release') {
          expect(lease).not.toBeNull();
          if (phase === 'held-lease') fixture.children[0].emit('exit', 1, null);
          await lease!.release();
        } else {
          expect(lease).toBeNull();
        }
        expect(released).toHaveBeenCalledOnce();
        expect(leaseFetch.mock.calls.map(([url, options]) => [String(url), options?.method])).toEqual([
          [`${coreEndpoint}/api/system/update-lease`, 'POST'],
          ...(phase === 'core-admission' ? [] : [[`${mediaEndpoint}/api/system/update-lease`, 'POST']]),
          ...(phase === 'lease-release' ? [[`${mediaEndpoint}/api/system/update-lease`, 'DELETE']] : []),
          [`${coreEndpoint}/api/system/update-lease`, 'DELETE'],
        ]);
        await vi.advanceTimersByTimeAsync(500);
        expect(fixture.spawnProcess).toHaveBeenCalledTimes(2);
        expect(fixture.manager.updateEndpoint).toBe(mediaEndpoint);
        expect(fixture.children[0].listenerCount('exit')).toBe(0);
        expect(fixture.environments[1].OPENH3_MEDIA_UI_TOKEN).toBe(fixture.environments[0].OPENH3_MEDIA_UI_TOKEN);
      } finally {
        reachable = true;
        await vi.advanceTimersByTimeAsync(10_000);
        fixture.manager.stop();
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );

  it('keeps a live but unreachable media listener fenced until release is confirmed', async () => {
    vi.useFakeTimers();
    const fixture = supervisedFixture();
    const mediaEndpoint = 'http://127.0.0.1:33002';
    let reachable = false;
    const stopped = vi.fn();
    const released = vi.fn();
    const leaseFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).startsWith(mediaEndpoint) && !reachable) throw new Error('transport unavailable');
      return new Response(JSON.stringify({ idle: true }));
    });
    try {
      await fixture.manager.start();
      const resume = fixture.manager.pauseRecovery(stopped);
      const lease = await acquireUpdateInstallLease(
        ['http://127.0.0.1:13422', mediaEndpoint],
        'live-unreachable-media-token',
        leaseFetch,
        () => {
          released();
          resume();
        }
      );
      expect(lease).toBeNull();
      expect(stopped).not.toHaveBeenCalled();
      expect(released).not.toHaveBeenCalled();
      expect(fixture.children[0].kill).not.toHaveBeenCalled();
      expect(fixture.spawnProcess).toHaveBeenCalledOnce();
      reachable = true;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(released).toHaveBeenCalledOnce();
      expect(fixture.children[0].listenerCount('exit')).toBe(1);
      expect(fixture.spawnProcess).toHaveBeenCalledOnce();
    } finally {
      reachable = true;
      await vi.advanceTimersByTimeAsync(10_000);
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('cancels startup readiness when shutdown begins without resurrecting or killing work early', async () => {
    const fixture = supervisedFixture();
    fixture.fetchImpl.mockImplementation(
      (_url, options?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
        })
    );
    try {
      const pending = fixture.manager.start();
      const stopped = expect(pending).rejects.toThrow('MEDIA_SERVICE_STOPPING');
      for (let i = 0; i < 6; i++) await Promise.resolve();
      fixture.manager.beginShutdown();
      await stopped;
      expect(fixture.children[0].kill).not.toHaveBeenCalled();
      expect(fixture.manager.updateEndpoint).toBeNull();
      expect(fixture.spawnProcess).toHaveBeenCalledOnce();
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('restores the same private pipe identity and capability after child recovery', async () => {
    vi.useFakeTimers();
    vi.spyOn(accountChannel, 'accountMediaFetch').mockImplementation(async () => new Response('{}'));
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const fixture = supervisedFixture({ accountMediaPrivateKey: key, accountMediaCapability: 'a'.repeat(64) });
    try {
      await fixture.manager.start();
      fixture.children[0].emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(500);
      expect(fixture.children[1].stdin.write.mock.calls).toEqual(fixture.children[0].stdin.write.mock.calls);
      expect(fixture.children[1].stdin.write).toHaveBeenCalledTimes(2);
      expect(fixture.environments[1].OPENH3_MEDIA_OWNED_PIPE).toBe('1');
      expect(Object.values(fixture.environments[1]).includes(key)).toBe(false);
      expect(fixture.manager.updateEndpoint).not.toBeNull();
    } finally {
      fixture.manager.stop();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it.each(['0', '-1', '65536', '19342.5', 'invalid'])('rejects an invalid configured port %s', (port) => {
    vi.stubEnv('OPENH3_MEDIA_PORT', port);
    expect(() => new MediaServiceProcess({ scriptPath: '', dataDir: '' })).toThrow('MEDIA_SERVICE_PORT_INVALID');
  });

  it('preserves the legacy port setting and lets an explicit port take precedence', () => {
    vi.stubEnv('OPENH3_MEDIA_PORT', undefined);
    vi.stubEnv('AIONUI_MEDIA_PORT', '19342');
    expect(new MediaServiceProcess({ scriptPath: '', dataDir: '' }).port).toBe(19342);
    expect(new MediaServiceProcess({ scriptPath: '', dataDir: '', port: 19344 }).port).toBe(19344);
  });

  it('uses the configured port for the child, readiness and recovery endpoints', async () => {
    vi.stubEnv('OPENH3_MEDIA_PORT', '19342');
    vi.stubEnv('AIONUI_MEDIA_PORT', '19399');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-service-port-'));
    const scriptPath = path.join(root, 'media-service.js');
    fs.writeFileSync(scriptPath, '');
    let childPort: string | undefined;
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const manager = new MediaServiceProcess({
      scriptPath,
      dataDir: root,
      backendPort: 13422,
      sleep: async () => undefined,
      fetchImpl,
      spawnProcess: (_command, _args, options) => {
        childPort = options.env.AIONUI_MEDIA_PORT;
        return { once: () => undefined, kill: () => undefined } as never;
      },
    });
    try {
      await manager.start();
      expect(childPort).toBe('19342');
      expect(manager.port).toBe(19342);
      expect(fetchImpl).toHaveBeenCalledWith(
        'http://127.0.0.1:19342/health',
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      expect(fetchImpl).toHaveBeenCalledWith(
        'http://127.0.0.1:19342/api/comfy/runtime-context',
        expect.objectContaining({ headers: expect.objectContaining({ 'x-openh3-ui-token': manager.uiToken }) })
      );
    } finally {
      manager.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects another instance even when its health endpoint is healthy', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-service-identity-'));
    const scriptPath = path.join(root, 'media-service.js');
    fs.writeFileSync(scriptPath, '');
    const kill = vi.fn();
    const manager = new MediaServiceProcess({
      scriptPath,
      dataDir: root,
      backendPort: 13422,
      sleep: async () => undefined,
      fetchImpl: async (url) => new Response('{}', { status: String(url).endsWith('/health') ? 200 : 403 }),
      spawnProcess: () => ({ once: () => undefined, kill }) as never,
    });
    try {
      await expect(manager.start()).rejects.toThrow('MEDIA_SERVICE_START_TIMEOUT');
      expect(kill).toHaveBeenCalledOnce();
    } finally {
      manager.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows the actual development renderer without allowing arbitrary origins', () => {
    expect(mediaServiceCorsHeaders('http://localhost:5173', 'http://localhost:5173/')).toMatchObject({
      'access-control-allow-origin': 'http://localhost:5173',
      vary: 'Origin',
    });
    expect(mediaServiceCorsHeaders('http://127.0.0.1:33001', 'http://localhost:5173')).toHaveProperty(
      'access-control-allow-origin',
      'http://127.0.0.1:33001'
    );
    expect(mediaServiceCorsHeaders('https://untrusted.example', 'http://localhost:5173')).not.toHaveProperty(
      'access-control-allow-origin'
    );
    expect(mediaServiceCorsHeaders('http://localhost:5173')).not.toHaveProperty('access-control-allow-origin');
  });

  it('starts the media process only after Core has published its actual backend port', () => {
    const source = fs.readFileSync(path.resolve('packages/desktop/src/index.ts'), 'utf8');
    const backendStartup = source.indexOf('const backendStartup = await startBackendOrExit');
    const portPublication = source.indexOf('exposeBackendPort(backendPort);', backendStartup);
    const mediaStartup = source.indexOf('mediaServiceProcess = new MediaServiceProcess');
    expect(backendStartup).toBeGreaterThan(0);
    expect(portPublication).toBeGreaterThan(backendStartup);
    expect(mediaStartup).toBeGreaterThan(portPublication);
  });

  it('updates an already running media child after Core recovery supplies its real port', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-service-recovery-'));
    const scriptPath = path.join(root, 'media-service.js');
    fs.writeFileSync(scriptPath, '');
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const manager = new MediaServiceProcess({
      scriptPath,
      dataDir: root,
      sleep: async () => undefined,
      fetchImpl,
      spawnProcess: () => ({ once: () => undefined, kill: () => undefined }) as never,
    });
    try {
      await manager.start();
      await manager.setBackendPort(13422);
      expect(fetchImpl).toHaveBeenCalledWith(
        'http://127.0.0.1:33002/api/comfy/runtime-context',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ backendPort: 13422 }),
          headers: expect.objectContaining({ 'x-openh3-ui-token': manager.uiToken }),
        })
      );
    } finally {
      manager.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { configured: undefined, expected: '1' },
    { configured: '0', expected: '0' },
    { configured: '1', expected: '1' },
  ])('starts a controlled child with system CA setting $configured → $expected', async ({ configured, expected }) => {
    vi.stubEnv('NODE_USE_SYSTEM_CA', configured);
    vi.stubEnv('NODE_EXTRA_CA_CERTS', 'custom-ca.pem');
    vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173');
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', undefined);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-service-process-'));
    const scriptPath = path.join(root, 'media-service.js');
    fs.writeFileSync(scriptPath, '');
    let started: { command: string; args: string[]; env: NodeJS.ProcessEnv; stdio: unknown } | undefined;
    const manager = new MediaServiceProcess({
      scriptPath,
      dataDir: root,
      backendPort: 13421,
      bundleRoot: path.join(root, 'h3-bundle'),
      sleep: async () => undefined,
      spawnProcess: (command, args, options) => {
        started = { command, args, env: options.env, stdio: options.stdio };
        return { once: () => undefined, kill: () => undefined } as never;
      },
      fetchImpl: async () => new Response(null, { status: 200 }),
    });
    try {
      await manager.start();
      expect(started?.args).toEqual([scriptPath]);
      expect(started?.env.AIONUI_MEDIA_PORT).toBe('33002');
      expect(started?.env.AIONUI_DATA_DIR).toBe(root);
      expect(started?.env.OPENH3_RESOURCES_ROOT).toBe(path.resolve('resources'));
      expect(started?.env.OPENH3_MEDIA_BACKEND_PORT).toBe('13421');
      expect(started?.env.OPENH3_MEDIA_UI_ORIGIN).toBe('http://localhost:5173');
      expect(started?.env.AIONUI_H3_BUNDLE_ROOT).toBe(path.join(root, 'h3-bundle'));
      expect(started?.env.NODE_USE_SYSTEM_CA).toBe(expected);
      expect(started?.env.NODE_EXTRA_CA_CERTS).toBe('custom-ca.pem');
      expect(started?.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
      expect(fs.existsSync(path.join(root, 'media-service.log'))).toBe(true);
    } finally {
      manager.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
