import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolveMediaBinary } from './mediaBinary';
import { resolveComfyResourcesRoot } from './comfy/planning/catalog';
import { accountMediaFetch } from './cloud/accountMediaChannel';

export const MEDIA_SERVICE_LISTENING = 'openh3:media:listening';
const DEFAULT_MEDIA_PORT = 33002;

function configuredMediaPort(): string | undefined {
  return process.env.OPENH3_MEDIA_PORT ?? process.env.AIONUI_MEDIA_PORT;
}

/** Resolve a single loopback port before Core snapshots its media context. */
export async function selectMediaPort(findPort: (preferred?: number) => Promise<number>): Promise<number> {
  const configured = configuredMediaPort();
  if (configured !== undefined) return Number(configured);
  try {
    return await findPort(DEFAULT_MEDIA_PORT);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EADDRINUSE') throw error;
    return findPort();
  }
}

/** Permit the application renderer, including its exact development origin. */
export function mediaServiceCorsHeaders(origin?: string, rendererUrl?: string): Record<string, string> {
  const allowed = new Set(['http://127.0.0.1:33001']);
  if (rendererUrl) {
    try {
      const url = new URL(rendererUrl);
      if (['http:', 'https:'].includes(url.protocol)) allowed.add(url.origin);
    } catch {
      /* An invalid renderer URL does not grant another origin access. */
    }
  }
  return {
    vary: 'Origin',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type,x-openh3-ui-token',
    ...(!origin || allowed.has(origin) ? { 'access-control-allow-origin': origin ?? 'http://127.0.0.1:33001' } : {}),
  };
}

export type MediaServiceProcessOptions = {
  scriptPath: string;
  dataDir: string;
  bundleRoot?: string;
  resourcesRoot?: string;
  port?: number;
  backendPort?: number;
  accountMediaCapability?: string;
  accountMediaPrivateKey?: string;
  command?: string;
  spawnProcess?: (
    command: string,
    args: string[],
    options: {
      cwd: string;
      windowsHide: boolean;
      env: NodeJS.ProcessEnv;
      stdio: ['ignore' | 'pipe', number, number, 'ipc'];
    }
  ) => ChildProcess;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

export class MediaServiceProcess {
  private child?: ChildProcess;
  private ready = false;
  private starting?: Promise<void>;
  private startupAbort?: AbortController;
  private closing = false;
  private generation = 0;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryNeeded = false;
  private recoveryAttempt = 0;
  private recoveryBlockedUntil = 0;
  private recoveryPauses = 0;
  private readyAt?: number;
  readonly port: number;
  /** Secret accepted only for consent actions initiated by the Electron UI. */
  readonly uiToken = crypto.randomBytes(32).toString('hex');
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly mediaPublicKey?: string;

  constructor(private readonly options: MediaServiceProcessOptions) {
    const configured = options.port ?? configuredMediaPort() ?? DEFAULT_MEDIA_PORT;
    this.port = Number(configured);
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535)
      throw new Error('MEDIA_SERVICE_PORT_INVALID');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    if (Boolean(options.accountMediaPrivateKey) !== Boolean(options.accountMediaCapability))
      throw new Error('CLOUD_MEDIA_DESKTOP_IDENTITY_REQUIRED');
    if (options.accountMediaPrivateKey) {
      const privateKey = crypto.createPrivateKey({
        key: Buffer.from(options.accountMediaPrivateKey, 'base64'),
        format: 'der',
        type: 'pkcs8',
      });
      this.mediaPublicKey = crypto
        .createPublicKey(privateKey)
        .export({ format: 'der', type: 'spki' })
        .toString('base64');
    }
  }

  /** Unknown/crashed services cannot authorize an update. */
  get updateEndpoint(): string | null {
    return !this.closing && this.child && this.ready ? `http://127.0.0.1:${this.port}` : null;
  }

  start(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('MEDIA_SERVICE_STOPPING'));
    if (this.starting) return this.starting;
    if (this.child && this.ready) return Promise.resolve();
    if (this.recoveryPauses) return Promise.reject(new Error('MEDIA_SERVICE_RECOVERY_PAUSED'));
    if (Date.now() < this.recoveryBlockedUntil) return Promise.reject(new Error('MEDIA_SERVICE_RECOVERY_COOLDOWN'));
    if (this.recoveryBlockedUntil) {
      this.recoveryBlockedUntil = 0;
      this.recoveryAttempt = 0;
    }
    this.clearRecoveryTimer();
    const generation = this.generation;
    const startupAbort = new AbortController();
    this.startupAbort = startupAbort;
    const pending = Promise.resolve()
      .then(() => this.launch(generation, startupAbort.signal))
      .finally(() => {
        if (this.starting === pending) this.starting = undefined;
        if (this.startupAbort === startupAbort) this.startupAbort = undefined;
        this.scheduleRecovery();
      });
    this.starting = pending;
    return pending;
  }

  private async launch(generation: number, startupSignal: AbortSignal): Promise<void> {
    if (this.closing || generation !== this.generation) throw new Error('MEDIA_SERVICE_STOPPING');
    if (!fs.existsSync(this.options.scriptPath)) throw new Error('MEDIA_SERVICE_SCRIPT_NOT_FOUND');
    fs.mkdirSync(this.options.dataDir, { recursive: true });
    const logPath = path.join(this.options.dataDir, 'media-service.log');
    const logHandle = fs.openSync(logPath, 'a');
    const command = this.options.command ?? process.execPath;
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      // Read at Node startup and inherited by download workers. Adds OS trust
      // to bundled/extra CAs without disabling certificate verification.
      NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA ?? '1',
      OPENH3_MEDIA_PORT: String(this.port),
      AIONUI_MEDIA_PORT: String(this.port),
      OPENH3_DATA_DIR: this.options.dataDir,
      AIONUI_DATA_DIR: this.options.dataDir,
      OPENH3_RESOURCES_ROOT: resolveComfyResourcesRoot(this.options.resourcesRoot),
      OPENH3_FFMPEG_PATH: resolveMediaBinary('ffmpeg'),
      OPENH3_FFPROBE_PATH: resolveMediaBinary('ffprobe'),
      AIONUI_FFMPEG_PATH: resolveMediaBinary('ffmpeg'),
      AIONUI_FFPROBE_PATH: resolveMediaBinary('ffprobe'),
      OPENH3_MEDIA_UI_TOKEN: this.uiToken,
      OPENH3_MEDIA_OWNED_PIPE: this.options.accountMediaCapability ? '1' : '0',
      OPENH3_MEDIA_UI_ORIGIN: process.env.ELECTRON_RENDERER_URL ?? '',
      AIONUI_MEDIA_UI_TOKEN: this.uiToken,
      ...(this.options.backendPort ? { OPENH3_MEDIA_BACKEND_PORT: String(this.options.backendPort) } : {}),
      ...(this.options.bundleRoot
        ? { OPENH3_H3_BUNDLE_ROOT: this.options.bundleRoot, AIONUI_H3_BUNDLE_ROOT: this.options.bundleRoot }
        : {}),
    };
    const start = this.options.spawnProcess ?? ((file, args, spawnOptions) => spawn(file, args, spawnOptions));
    let spawned: ChildProcess | undefined;
    try {
      if (this.closing || this.recoveryPauses || generation !== this.generation) {
        this.recoveryNeeded = !this.closing;
        throw new Error('MEDIA_SERVICE_RECOVERY_PAUSED');
      }
      this.child = start(command, [this.options.scriptPath], {
        cwd: this.options.dataDir,
        windowsHide: true,
        env,
        stdio: [this.options.accountMediaCapability ? 'pipe' : 'ignore', logHandle, logHandle, 'ipc'],
      });
      const launched = this.child;
      spawned = launched;
      launched.once('exit', (code, signal) => this.childFailed(launched, code, signal));
      launched.once('error', () => this.childFailed(launched, null, null));
      this.child.stdin?.on('error', () => {
        /* Closed child transport; recovery starts a new pipe. */
      });
      if (this.options.accountMediaPrivateKey)
        this.child.stdin?.write(JSON.stringify({ privateKey: this.options.accountMediaPrivateKey }) + '\n');
    } catch (error) {
      this.recoveryNeeded = !this.closing;
      if (spawned && this.child === spawned) {
        this.child = undefined;
        this.ready = false;
        spawned.kill();
      }
      throw error;
    } finally {
      fs.closeSync(logHandle);
    }
    const launched = this.child;
    const deadline = Date.now() + 15_000;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (this.closing || generation !== this.generation) throw new Error('MEDIA_SERVICE_STOPPING');
      if (!launched || this.child !== launched) throw new Error('MEDIA_SERVICE_EXITED_DURING_START');
      if (Date.now() >= deadline) break;
      await this.waitForProbe(launched);
      try {
        const response = await this.fetchImpl(`http://127.0.0.1:${this.port}/health`, {
          signal: AbortSignal.any([
            startupSignal,
            AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now()))),
          ]),
        });
        await response.body?.cancel();
        if (response.ok && this.child === launched && !this.closing && generation === this.generation) {
          // The token handshake prevents another instance's healthy listener
          // from being mistaken for the child we just launched.
          if (this.options.backendPort) {
            // Readiness probes must authenticate sequentially before retrying.
            // eslint-disable-next-line no-await-in-loop
            await this.setBackendPort(
              this.options.backendPort,
              AbortSignal.any([startupSignal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
            );
          } else if (this.mediaPublicKey) {
            const verified = await accountMediaFetch(
              '/health',
              {},
              undefined,
              AbortSignal.any([startupSignal, AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now())))]),
              {
                port: this.port,
                publicKey: this.mediaPublicKey,
              }
            );
            await verified.body?.cancel();
            if (!verified.ok) continue;
          }
          if (this.child === launched && !this.closing && generation === this.generation) {
            this.ready = true;
            this.readyAt = Date.now();
            this.recoveryNeeded = false;
            return;
          }
        }
      } catch {
        /* wait for the child service to bind */
      }
    }
    if (this.child === launched) {
      this.child = undefined;
      this.ready = false;
      this.recoveryNeeded = !this.closing;
      launched?.kill();
    }
    throw new Error('MEDIA_SERVICE_START_TIMEOUT');
  }

  // A listen notification only advances the next probe. Older bundles and
  // launchers without IPC still poll, and all paths require the same handshake.
  private waitForProbe(child: ChildProcess): Promise<void> {
    if (!child.connected) return this.sleep(250);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        child.off('message', onMessage);
        resolve();
      };
      const onMessage = (message: unknown) => {
        if (message === MEDIA_SERVICE_LISTENING) finish();
      };
      const timer = setTimeout(finish, 250);
      child.on('message', onMessage);
    });
  }

  private childFailed(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    if (this.readyAt !== undefined && Date.now() - this.readyAt >= 60_000) this.recoveryAttempt = 0;
    this.child = undefined;
    this.ready = false;
    this.readyAt = undefined;
    this.recoveryNeeded = !this.closing;
    console.warn('[media-service] Owned child exited', { pid: child.pid, code, signal, closing: this.closing });
    this.scheduleRecovery();
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  private scheduleRecovery(): void {
    if (
      this.closing ||
      this.recoveryPauses ||
      this.starting ||
      this.child ||
      this.recoveryTimer ||
      !this.recoveryNeeded
    )
      return;
    const delays = [500, 1500, 5000];
    if (this.recoveryAttempt >= delays.length) {
      this.recoveryNeeded = false;
      this.recoveryBlockedUntil = Date.now() + 60_000;
      console.error('[media-service] Automatic recovery exhausted', { attempts: this.recoveryAttempt });
      return;
    }
    const delay = delays[this.recoveryAttempt++];
    console.info('[media-service] Restarting owned child', { attempt: this.recoveryAttempt, delayMs: delay });
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (this.closing || this.recoveryPauses) return;
      this.recoveryNeeded = false;
      void this.start().catch(() => {
        if (!this.closing) {
          this.recoveryNeeded = true;
          this.scheduleRecovery();
        }
      });
    }, delay);
    this.recoveryTimer.unref?.();
  }

  /** Preserve update admission leases until a failed install handoff releases them. */
  pauseRecovery(onOwnedChildExit?: () => void): () => void {
    this.recoveryPauses += 1;
    this.clearRecoveryTimer();
    // An exited captured child no longer owns its update-admission gate. A
    // failed HTTP probe alone never establishes that this listener is gone.
    const child = this.child;
    const observeExit = () => onOwnedChildExit?.();
    if (onOwnedChildExit) child?.once('exit', observeExit);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (onOwnedChildExit) child?.removeListener('exit', observeExit);
      this.recoveryPauses -= 1;
      this.scheduleRecovery();
    };
  }

  /** Disable recovery at the irreversible quit decision without interrupting active media work. */
  beginShutdown(): void {
    this.closing = true;
    this.generation += 1;
    this.recoveryNeeded = false;
    this.clearRecoveryTimer();
    this.startupAbort?.abort(new Error('MEDIA_SERVICE_STOPPING'));
  }

  /** Refresh Core connectivity after recovery without interrupting media work. */
  async setBackendPort(backendPort: number, startupSignal?: AbortSignal): Promise<void> {
    if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535)
      throw new Error('MEDIA_SERVICE_BACKEND_PORT_INVALID');
    this.options.backendPort = backendPort;
    if (!this.child) return;
    if (this.options.accountMediaCapability && this.child.stdin?.writable)
      this.child.stdin.write(
        JSON.stringify({
          port: backendPort,
          capability: this.options.accountMediaCapability,
        }) + '\n'
      );
    const headers = { 'content-type': 'application/json', 'x-openh3-ui-token': this.uiToken };
    const body = JSON.stringify({ backendPort });
    const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(startupSignal ? [startupSignal] : [])]);
    const response = this.mediaPublicKey
      ? await accountMediaFetch('/api/comfy/runtime-context', headers, body, signal, {
          port: this.port,
          publicKey: this.mediaPublicKey,
        })
      : await this.fetchImpl(`http://127.0.0.1:${this.port}/api/comfy/runtime-context`, {
          method: 'POST',
          headers,
          body,
          signal,
        });
    await response.body?.cancel();
    if (!response.ok) throw new Error('MEDIA_SERVICE_BACKEND_SYNC_FAILED');
  }

  stop(): void {
    this.beginShutdown();
    this.ready = false;
    const child = this.child;
    this.child = undefined;
    child?.kill();
  }
}
