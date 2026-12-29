import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { videoMcpClient } from './media/videoMcpClient';
import { AccountMediaBroker } from '@/process/services/media/cloud/accountMediaBroker';
import { CloudVideoService } from '@/process/services/media/cloud/CloudVideoService';
import { handleCloudVideoRoute } from '@/process/services/media/cloud/routes';
import {
  accountImage,
  accountVideo,
  accountMediaFailure,
  ACCOUNT_MEDIA_AGENT_RULES,
} from '@/process/services/media/cloud/accountMediaTool';
import { accountMediaFetch, desktopChallenge } from '@/process/services/media/cloud/accountMediaChannel';
import * as accountMediaChannel from '@/process/services/media/cloud/accountMediaChannel';
import { accountMediaId } from '@/common/chat/document/creation/accountMedia';
import { generatedImagePaths } from '@/common/chat/document/creation/toolResults';
import * as imageGenCore from '@/common/chat/imageGenCore';
import { buildSpawnEnv } from '../../../../packages/web-host/src/backend-launcher';
type ToolReply = { content: Array<{ text: string }>; isError?: boolean };
type Callback = (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<ToolReply>;
const registered = vi.hoisted(() => new Map<string, Callback>());
const toolSchemas = vi.hoisted(() => new Map<string, z.ZodRawShape>());
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    tool(name: string, _description: string, schema: z.ZodRawShape, callback: Callback) {
      registered.set(name, callback);
      toolSchemas.set(name, schema);
    }
    async connect() {}
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));
const invoke = (name: string, args: Record<string, unknown>) =>
  registered.get(name)!(args, { signal: AbortSignal.timeout(20000) });

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const clean of cleanup.splice(0).toReversed()) clean();
});

it('checks the Core listener and socket before releasing proof, capability or paid inputs', async () => {
  const capability = 'c'.repeat(64);
  let mode: 'valid' | 'wrong-key' | 'wrong-peer' | 'closed-socket' = 'valid';
  const protectedPaths: string[] = [];
  const challenges: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/cloud-account/media/challenge') {
      challenges.push(req.headers);
      const signature = createHmac('sha256', mode === 'wrong-key' ? 'old-launch-key' : capability)
        .update(
          [
            'openh3:media:core:v1',
            url.searchParams.get('nonce'),
            req.socket.localPort,
            mode === 'wrong-peer' ? 0 : req.socket.remotePort,
          ].join('\0')
        )
        .digest('base64');
      if (mode === 'closed-socket') res.setHeader('connection', 'close');
      res.end(JSON.stringify({ signature }));
      return;
    }
    protectedPaths.push(url.pathname);
    if (url.pathname === '/api/runtime/conversations/verify') {
      expect(req.headers['x-openh3-runtime-token']).toBe('synthetic-runtime');
      res.writeHead(204).end();
    } else if (url.pathname === '/health') {
      res.setHeader('set-cookie', ['unrelated=a', 'aionui-csrf-token=' + 'f'.repeat(64) + '; Path=/']);
      res.end('healthy');
    } else {
      expect(req.headers['x-openh3-cloud-capability']).toBe(capability);
      expect(req.headers['x-csrf-token']).toBe('f'.repeat(64));
      res.writeHead(200, { 'content-type': 'image/png' }).end('fixture');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const broker = new AccountMediaBroker(() => ({ port: (server.address() as { port: number }).port, capability }));
  const runtime = { userId: 'system_default_user', conversationId: 'chat', token: 'synthetic-runtime' };
  const image = () => broker.image({ accountId: 'account', modelId: 'image', binding: 'session' }, { prompt: 'paid' });
  await broker.verify(runtime);
  expect(await (await image()).text()).toBe('fixture');
  const legitimate = [...protectedPaths];
  for (const rejected of ['wrong-key', 'wrong-peer', 'closed-socket'] as const) {
    mode = rejected;
    await expect(broker.verify(runtime)).rejects.toThrow('CLOUD_MEDIA_ENDPOINT_UNVERIFIED');
    await expect(image()).rejects.toThrow('CLOUD_MEDIA_ENDPOINT_UNVERIFIED');
  }
  expect(protectedPaths).toEqual(legitimate);
  for (const h of challenges) {
    expect(h['x-openh3-runtime-token']).toBeUndefined();
    expect(h['x-openh3-cloud-capability']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
  }
});

it.each(['image', 'video'] as const)(
  'checks the invocation selection after the real Core %s challenge before writing paid bytes',
  async (kind) => {
    const capability = 'd'.repeat(64);
    let challenges = 0;
    let healthReads = 0;
    let generations = 0;
    let selected = true;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === '/api/cloud-account/media/challenge') {
        challenges++;
        if (challenges === 2) selected = false;
        const signature = createHmac('sha256', capability)
          .update(
            ['openh3:media:core:v1', url.searchParams.get('nonce'), req.socket.localPort, req.socket.remotePort].join(
              '\0'
            )
          )
          .digest('base64');
        res.end(JSON.stringify({ signature }));
      } else if (url.pathname === '/health') {
        healthReads++;
        res.setHeader('set-cookie', 'aionui-csrf-token=' + 'f'.repeat(64) + '; Path=/');
        res.end('healthy');
      } else {
        generations++;
        if (kind === 'image') res.writeHead(200, { 'content-type': 'image/png' }).end('fixture');
        else
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              success: true,
              data: { job_id: 'remote', status: 'queued' },
            })
          );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const broker = new AccountMediaBroker(() => ({ port: (server.address() as { port: number }).port, capability }));
    const guard = () => {
      if (!selected) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    };
    await expect(
      broker[kind]({ accountId: 'account', modelId: kind, binding: 'grant' }, { prompt: 'paid' }, guard)
    ).rejects.toThrow('CLOUD_MEDIA_SELECTION_CHANGED');
    expect(challenges).toBe(2);
    expect(healthReads).toBe(1);
    expect(generations).toBe(0);
  }
);

async function fixture(v2?: unknown[], onCoreRequest?: (route: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-media-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const ref = { accountId: 'subject', modelId: 'img-fixture' };
  const vid = { accountId: 'subject', modelId: 'vid-fixture' };
  const conversationId = 'chat-one';
  let account = ref.accountId;
  let currentGrant = 'grant-subject';
  let statusReads = 0;
  let downloads = 0;
  let onRead: ((operation: 'status' | 'download', count: number) => Response | undefined) | undefined;
  let creation: unknown;
  const firstFrame = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const mp4 = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
  const csrf = 'f'.repeat(64);
  const receipt = { job_id: 'private-remote-receipt', status: 'queued' };
  const upstream: unknown[] = [];
  let videoReply: (() => Response) | undefined;
  let beforeDispatch = false;
  const success = (data: unknown) => Response.json({ success: true, data });
  const broker = new AccountMediaBroker(
    () => ({ port: 11, capability: 'media-only' }),
    async (url, init) => {
      const route = new URL(url as string).pathname;
      onCoreRequest?.(route);
      const h = new Headers(init?.headers);
      if (route === '/api/runtime/conversations/verify')
        return new Response(null, {
          status:
            h.get('x-openh3-runtime-token') === 'valid' && h.get('x-openh3-conversation-id') === conversationId
              ? 204
              : 401,
        });
      if (route === '/api/conversations/' + conversationId)
        return success({ id: conversationId, extra: { creation_request: creation } });
      if (route === '/health')
        return new Response(null, { headers: { 'set-cookie': 'aionui-csrf-token=' + csrf + '; Path=/' } });
      expect(h.get('x-openh3-cloud-capability')).toBe('media-only');
      if (route.endsWith('media/session'))
        return success({ account_id: '42', account_key: account, binding: currentGrant });
      if (route.endsWith('media-models-v2'))
        return v2
          ? success({ version: 2, account_id: '42', account_key: account, models: v2 })
          : Response.json({ code: 'CLOUD_MEDIA_CATALOG_V2_UNAVAILABLE' }, { status: 404 });
      if (route.endsWith('media-models'))
        return success({
          account_id: '42',
          account_key: account,
          models: [
            { model_id: ref.modelId, display_name: 'Image', kind: 'image', capabilities: ['text-to-image'] },
            { model_id: 'other-image', display_name: 'Other image', kind: 'image', capabilities: ['text-to-image'] },
            {
              model_id: vid.modelId,
              display_name: 'Video',
              kind: 'video',
              capabilities: ['text-to-video', 'image-to-video'],
            },
            { model_id: 'other-video', display_name: 'Other video', kind: 'video', capabilities: ['text-to-video'] },
          ],
        });
      const body = JSON.parse(String(init?.body));
      expect(h.get('cookie')).toBe('aionui-csrf-token=' + csrf);
      expect(h.get('x-csrf-token')).toBe(csrf);
      expect(body.binding).toBe('grant-subject');
      if (route.endsWith('/image')) {
        upstream.push(body);
        return new Response(firstFrame, { headers: { 'content-type': 'image/png' } });
      }
      if (route.endsWith('/video')) {
        if (!beforeDispatch) upstream.push(body);
        return videoReply?.() ?? success(receipt);
      }
      expect(body.job_id).toBe(receipt.job_id);
      if (route.endsWith('/status')) {
        statusReads++;
        if (body.binding !== currentGrant) return Response.json({ code: 'CLOUD_CONFLICT' }, { status: 409 });
        return onRead?.('status', statusReads) ?? success({ ...receipt, status: 'completed' });
      }
      if (route.endsWith('/content')) {
        downloads++;
        return onRead?.('download', downloads) ?? new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
      }
      throw new Error('unexpected fixture route ' + route);
    }
  );
  const key = generateKeyPairSync('ed25519');
  const options = {
    root: path.join(root, 'jobs'),
    accountBroker: broker,
    signChallenge: (challenge: Buffer) => sign(null, challenge, key.privateKey).toString('base64'),
  };
  let service = new CloudVideoService(options);
  let nextChallenge: (() => Promise<void>) | undefined;
  const server = http.createServer(async (req, res) => {
    if (nextChallenge && req.url?.includes('/account-challenge?')) {
      const pause = nextChallenge;
      nextChallenge = undefined;
      await pause();
    }
    const json = (r: http.ServerResponse, status: number, data: unknown) => {
      r.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    };
    try {
      await handleCloudVideoRoute(req, res, new URL(req.url!, 'http://localhost'), {
        service,
        uiToken: 'ui',
        json,
        body: async (): Promise<unknown> => ({}),
      });
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    service.close();
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port;
  const launch = buildSpawnEnv(undefined, undefined, 'desktop-owned', {
    port,
    publicKey: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    defaultsFile: path.join(options.root, 'account-defaults.json'),
  });
  vi.stubEnv('OPENH3_DESKTOP_MEDIA_CONTEXT', launch.OPENH3_DESKTOP_MEDIA_CONTEXT);
  vi.stubEnv('OPENH3_MEDIA_PORT', '15'); // Wrong legacy endpoint must never receive runtime credentials.
  vi.stubEnv('OPENH3_CONVERSATION_ID', conversationId);
  vi.stubEnv('OPENH3_USER_ID', 'system_default_user');
  vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'valid');
  vi.stubEnv('OPENH3_CREATION_REQUEST_ID', '');
  vi.stubEnv('OPENH3_MEDIA_WORKSPACE', workspace);
  const api = (p: string, value?: unknown, token?: string) =>
    fetch(`http://127.0.0.1:${port}/api/cloud-video/${p}`, {
      method: value ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-openh3-ui-token': token } : {}) },
      body: value ? JSON.stringify(value) : undefined,
    });
  return {
    workspace,
    conversationId,
    ref,
    vid,
    upstream,
    mp4,
    firstFrame,
    api,
    rawApi: (kind: 'image' | 'video', body: string) =>
      fetch(`http://127.0.0.1:${port}/api/cloud-video/account-${kind}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openh3-runtime-token': 'valid',
          'x-openh3-user-id': 'system_default_user',
        },
        body,
      }),
    service: () => service,
    pauseNextChallenge: (pause: () => Promise<void>) => {
      nextChallenge = pause;
    },
    reload: (beforeRestart?: () => void) => {
      service.close();
      beforeRestart?.();
      service = new CloudVideoService(options);
    },
    switchAccount: () => {
      account = 'another';
      currentGrant = 'grant-another';
    },
    relogin: () => {
      currentGrant = 'fresh-grant-for-same-subject';
    },
    onVideo: (reply: () => Response, preDispatch = false) => {
      videoReply = reply;
      beforeDispatch = preDispatch;
    },
    statusReads: () => statusReads,
    downloads: () => downloads,
    onRead: (hook: typeof onRead) => {
      onRead = hook;
    },
    setCreation: (value: unknown) => {
      creation = value;
    },
    persisted: () => fs.readFileSync(path.join(options.root, 'cloud-video.json'), 'utf8'),
  };
}

describe('account media selection, execution and artifact delivery', () => {
  describe.each([1, 2])('v%s account video reservations', (version) => {
    const setup = async () => {
      const f = await fixture(
        version === 2
          ? [
              { model_id: 'vid-fixture', display_name: 'Video A', kind: 'video', modes: ['text_to_video'] },
              { model_id: 'other-video', display_name: 'Video B', kind: 'video', modes: ['text_to_video'] },
            ]
          : undefined
      );
      vi.stubEnv('OPENH3_MEDIA_ACCOUNT_ONLY', '0');
      await import('@/process/resources/builtinMcp/videoMediaServer');
      f.service().setAccountDefault('video', f.vid);
      const submissionId = randomUUID();
      const generate = (id = submissionId) =>
        invoke('openh3_cloud_video_generate', { input: { prompt: 'original' }, submissionId: id });
      const status = (jobId: string) => invoke('openh3_cloud_video_status', { jobId, waitMs: 0 });
      const defaults = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile as string;
      const runtime = { conversationId: f.conversationId, userId: 'system_default_user', token: 'valid' };
      const replay = (id = submissionId) =>
        f.service().replayAccount({ conversationId: f.conversationId }, runtime, id);
      return { ...f, submissionId, generate, status, defaults, replay };
    };

    const expectNotSent = (reply: ToolReply, reason = 'CLOUD_MEDIA_SELECTION_CHANGED') => {
      const result = JSON.parse(reply.content[0].text);
      expect(result).toMatchObject({
        code: 'CLOUD_VIDEO_SUBMISSION_NOT_SENT',
        state: 'not_sent',
        reason,
        transient: false,
        stopPolling: true,
        automaticRetryAllowed: false,
      });
      expect(result.instruction).toMatch(/new submissionId/i);
      expect(result.instruction).toMatch(/new user request/i);
      expect(reply.content[0].text).not.toMatch(/cloudVideoJobId|jobId|"job"|wait|pending/i);
    };

    it.each([
      [401, 'CLOUD_AUTH_REQUIRED'],
      [409, 'CLOUD_CONFLICT'],
      [502, 'CLOUD_VIDEO_SUBMISSION_UNCERTAIN'],
      [502, 'CLOUD_PROTOCOL'],
      [422, 'CLOUD_MEDIA_CAPABILITY_UNSUPPORTED'],
    ] as const)('preserves the original identity on a post-dispatch %s %s', async (status, code) => {
      const f = await setup();
      f.onVideo(() => Response.json({ code }, { status }));
      const first = await f.generate();
      const original = JSON.parse(first.content[0].text).job;
      expect(f.upstream).toEqual([expect.objectContaining({ model: f.vid.modelId })]);
      const uncertain = status !== 422;
      expect(original).toMatchObject({ status: 'failed', stage: 'failed', submissionUncertain: uncertain });
      expect(JSON.parse(f.persisted()).jobs[0].job.submissionUncertain).toBe(uncertain);
      f.reload();
      const recovered = await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
      const replay = await f.generate(f.submissionId.toUpperCase());
      const snapshot = await f.status(original.id);
      for (const reply of [first, recovered, replay, snapshot]) {
        const data = JSON.parse(reply.content[0].text);
        expect(data).toMatchObject({
          cloudVideoJobId: original.id,
          job: { id: original.id, submissionUncertain: uncertain },
          stopPolling: true,
          automaticRetryAllowed: false,
        });
        if (uncertain) {
          expect(data.instruction).toMatch(/may have (received|accepted)/i);
          expect(data.instruction).toMatch(/do not resubmit/i);
          expect(data.instruction).not.toMatch(/new (request|generation|submissionId)/i);
        }
      }
      await f.service().poll();
      expect(f.statusReads()).toBe(0);
      expect(f.upstream).toHaveLength(1);
    });

    it.each([
      [401, 'CLOUD_AUTH_REQUIRED'],
      [409, 'CLOUD_CONFLICT'],
      [503, 'CLOUD_TRANSPORT'],
    ] as const)(
      'honors verified Core pre-dispatch rejection %s without charging or reusing the identity',
      async (status, reason) => {
        const f = await setup();
        f.onVideo(
          () => Response.json({ code: reason }, { status, headers: { 'x-openh3-video-submission': 'not-sent' } }),
          true
        );
        expectNotSent(await f.generate(), reason);
        f.reload();
        expectNotSent(await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId }), reason);
        expectNotSent(await f.generate(), reason);
        expect(f.upstream).toHaveLength(0);
        expect(f.statusReads()).toBe(0);
      }
    );

    it('keeps the paid outcome unknown when the original grant disappears during the POST', async () => {
      const f = await setup();
      f.onVideo(() => {
        expect(f.upstream).toHaveLength(1);
        f.relogin();
        return Response.json({ code: 'CLOUD_CONFLICT' }, { status: 409 });
      });
      const first = JSON.parse((await f.generate()).content[0].text);
      expect(first.job.submissionUncertain).toBe(true);
      f.reload();
      expect(JSON.parse(f.persisted()).jobs[0].job).toMatchObject({ id: first.job.id, submissionUncertain: true });
      for (const reply of [
        await f.generate(),
        await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId }),
      ]) {
        expect(reply.content[0].text).toContain('CLOUD_MEDIA_ACCOUNT_CHANGED');
        expect(reply.content[0].text).not.toContain(first.job.id);
      }
      expect(f.upstream).toHaveLength(1);
    });

    it('uses exact historical case and refuses an ambiguous submission after an upgrade', async () => {
      const f = await setup();
      const lower = 'adba6070-cfa6-4555-b20a-a90ccee935cb';
      const upper = lower.toUpperCase();
      const mixed = 'A' + lower.slice(1);
      const first = JSON.parse((await f.generate(lower)).content[0].text).job;
      const read = (submissionId: string) => invoke('openh3_cloud_video_recover', { submissionId });
      expect(JSON.parse((await read(upper)).content[0].text).job.id).toBe(first.id);
      f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
      const second = JSON.parse((await f.generate()).content[0].text).job;
      const legacy = JSON.parse(f.persisted());
      legacy.jobs[1].job.submissionId = upper;
      legacy.jobs[1].job.remoteId = 'other-remote-receipt';
      fs.writeFileSync(path.join(path.dirname(f.defaults), 'cloud-video.json'), JSON.stringify(legacy));
      f.reload();
      for (const [id, job] of [
        [upper, second],
        [lower, first],
      ] as const) {
        for (const reply of [await read(id), await f.generate(id), await f.status(job.id)]) {
          expect(JSON.parse(reply.content[0].text).job).toMatchObject({
            id: job.id,
            model: job.model,
            submissionId: id,
          });
        }
      }
      for (const reply of [await read(mixed), await f.generate(mixed)]) {
        expect(reply.isError).toBe(true);
        expect(reply.content[0].text).toContain('CLOUD_VIDEO_SUBMISSION_AMBIGUOUS');
        expect(reply.content[0].text).toContain('openh3_cloud_video_status');
        expect(reply.content[0].text).not.toContain(first.id);
        expect(reply.content[0].text).not.toContain(second.id);
      }
      f.reload();
      expect((await f.replay(upper))?.id).toBe(second.id);
      expect(JSON.parse(f.persisted()).jobs).toHaveLength(2);
      expect(f.upstream).toEqual([
        expect.objectContaining({ model: f.vid.modelId }),
        expect.objectContaining({ model: 'other-video' }),
      ]);
    });

    it.each([
      'CLOUD_MEDIA_DEFAULT_INVALID',
      'CLOUD_VIDEO_SUBMISSION_UNCERTAIN',
      'CLOUD_VIDEO_GENERATION_FAILED',
      'CLOUD_CONFLICT',
    ])('recovers only a known historical receipt write failure (%s)', async (error) => {
      const f = await setup();
      const original = JSON.parse((await f.generate()).content[0].text).job;
      const legacy = JSON.parse(f.persisted());
      const localFailure = ['CLOUD_MEDIA_DEFAULT_INVALID', 'CLOUD_VIDEO_SUBMISSION_UNCERTAIN'].includes(error);
      Object.assign(legacy.jobs[0].job, {
        status: 'failed',
        stage: 'failed',
        submissionUncertain: localFailure,
        error,
      });
      fs.writeFileSync(path.join(path.dirname(f.defaults), 'cloud-video.json'), JSON.stringify(legacy));
      f.reload();
      const status = vi.spyOn(f.service().accountBroker, 'status');
      await f.service().poll();
      f.reload();
      await f.service().poll();
      const recovered = JSON.parse(
        (await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId })).content[0].text
      );
      expect(recovered.job).toMatchObject({ id: original.id, status: localFailure ? 'succeeded' : 'failed' });
      expect(recovered.job.submissionUncertain).toBeFalsy();
      expect(status).toHaveBeenCalledTimes(localFailure ? 1 : 0);
      if (localFailure)
        expect(status).toHaveBeenCalledWith(
          expect.objectContaining({ modelId: f.vid.modelId }),
          'private-remote-receipt'
        );
      expect(f.statusReads()).toBe(localFailure ? 1 : 0);
      expect(JSON.parse((await f.generate()).content[0].text).job.id).toBe(original.id);
      expect(f.upstream).toHaveLength(1);
    });

    it.each([
      'CLOUD_CONFLICT',
      'CLOUD_AUTH_REQUIRED',
      'CLOUD_MEDIA_HTTP_401',
      'CLOUD_MEDIA_HTTP_409',
      'CLOUD_VIDEO_HTTP_401',
      'CLOUD_VIDEO_HTTP_409',
    ])('protects a historical interrupted POST with no receipt (%s)', async (error) => {
      const f = await setup();
      const original = JSON.parse((await f.generate()).content[0].text).job;
      const legacy = JSON.parse(f.persisted());
      Object.assign(legacy.jobs[0].job, { status: 'failed', stage: 'failed', submissionUncertain: false, error });
      delete legacy.jobs[0].job.remoteId;
      fs.writeFileSync(path.join(path.dirname(f.defaults), 'cloud-video.json'), JSON.stringify(legacy));
      f.reload();
      await f.service().poll();
      f.reload();
      expect(await f.replay()).toMatchObject({ id: original.id, submissionUncertain: true, status: 'failed' });
      expect(JSON.parse((await f.generate()).content[0].text).job.id).toBe(original.id);
      expect(f.statusReads()).toBe(0);
      expect(f.upstream).toHaveLength(1);
    });

    it.each(['delayed handshake', 'pending then replay', 'accepted', 'lost receipt'])(
      'keeps one identity across real MCP process replacement (%s)',
      async (scenario) => {
        const f = await setup();
        const producer = await videoMcpClient('account');
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const broker = f.service().accountBroker;
        const send = broker.video.bind(broker);
        const lost = scenario === 'lost receipt';
        const withdrawn = scenario !== 'accepted' && !lost;
        vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
          if (lost) await send(...args);
          reached.resolve();
          await release.promise;
          if (lost) throw new Error('lost receipt');
          return send(...args);
        });
        const original = producer.generate(f.submissionId).catch(() => null);
        const resume = Promise.withResolvers<void>();
        try {
          await Promise.race([
            reached.promise,
            original.then(() => {
              throw new Error('did not pause before completion');
            }),
          ]);
          const id = JSON.parse(f.persisted()).jobs[0].job.id;
          if (withdrawn || lost) f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
          await producer.close();
          expect(await original).toBeNull();
          const reader = await videoMcpClient(scenario === 'accepted' ? 'ordinary' : 'account');
          expect(reader.pid).not.toBe(producer.pid);
          const delayed = scenario === 'delayed handshake';
          const connected = Promise.withResolvers<void>();
          if (delayed)
            f.pauseNextChallenge(async () => {
              connected.resolve();
              await resume.promise;
            });
          // Even an old Agent that replays generate must not be able to pay B.
          const duplicate = reader.generate(f.submissionId);
          if (delayed) await connected.promise;
          else {
            const pending = await duplicate;
            expect(JSON.parse(pending.content[0].text)).toMatchObject({
              code: 'CLOUD_VIDEO_SUBMISSION_PENDING',
              transient: true,
            });
            expect(pending.content[0].text).not.toContain(id);
          }
          expect(f.upstream).toHaveLength(lost ? 1 : 0);
          release.resolve();
          await vi.waitFor(() => expect(f.service().updateIdle()).toBe(true));
          await f.service().poll();
          resume.resolve();
          const late = delayed ? await duplicate : await reader.generate(f.submissionId);
          expect(f.upstream).toHaveLength(withdrawn ? 0 : 1);
          if (withdrawn) expectNotSent(late);
          else expect(JSON.parse(late.content[0].text).job.id).toBe(id);
          f.reload();
          const recovered = await reader.recover(f.submissionId);
          if (withdrawn) {
            expectNotSent(recovered);
            expectNotSent(await reader.generate(f.submissionId));
            expect(f.upstream).toEqual([]);
            expect(f.statusReads()).toBe(0);
          } else {
            const result = JSON.parse(recovered.content[0].text);
            expect(result).toMatchObject({
              cloudVideoJobId: id,
              stopPolling: true,
              job: { id, model: f.vid.modelId, status: lost ? 'failed' : 'succeeded' },
            });
            expect(!!result.job.submissionUncertain).toBe(lost);
            expect(f.upstream).toEqual([expect.objectContaining({ model: f.vid.modelId })]);
            expect(f.statusReads()).toBe(lost ? 0 : 1);
          }
          expect(await reader.describeGenerate()).toMatch(
            /lost response.*reconnect.*restart.*openh3_cloud_video_recover/i
          );
        } finally {
          resume.resolve();
          release.resolve();
          await original;
        }
      },
      30000
    );

    it.each(['verify', 'grant', 'read-only'] as const)(
      'reports a definite withdrawal after delayed %s authorization',
      async (phase) => {
        const f = await setup();
        const checking = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const broker = f.service().accountBroker;
        const send = broker.video.bind(broker);
        vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
          checking.resolve();
          await release.promise;
          return send(...args);
        });
        const original = f.generate();
        await checking.promise;
        const readOnly = phase === 'read-only';
        f.service().setAccountDefault('video', readOnly ? null : { ...f.vid, modelId: 'other-video' });
        const reader = readOnly ? await videoMcpClient('recovery') : undefined;
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const method = phase === 'grant' ? 'assertAccount' : 'verify';
        const authorize = broker[method].bind(broker);
        vi.spyOn(broker, method).mockImplementationOnce(async (value) => {
          started.resolve();
          await finish.promise;
          await authorize(value);
        });
        try {
          const late = reader ? reader.recover(f.submissionId) : f.generate();
          await started.promise;
          release.resolve();
          expect((await original).content[0].text).toContain('CLOUD_MEDIA_SELECTION_CHANGED');
          expect(f.service().updateIdle()).toBe(true);
          finish.resolve();
          expectNotSent(await late);
          if (reader) expectNotSent(await reader.recover(f.submissionId));
          expect(f.upstream).toEqual([]);
          expect(f.statusReads()).toBe(0);
        } finally {
          release.resolve();
          finish.resolve();
          await original;
        }
      },
      20000
    );

    it('bounds checking by the original reservation and never generates from a read-only miss', async () => {
      const f = await setup();
      const recover = () => invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
      const before = f.persisted();
      const catalog = vi.spyOn(f.service().accountBroker, 'catalog');
      expect((await recover()).content[0].text).toContain('CLOUD_VIDEO_JOB_MISSING');
      expect(f.persisted()).toEqual(before);
      expect(catalog).not.toHaveBeenCalled();
      const checking = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const broker = f.service().accountBroker;
      const send = broker.video.bind(broker);
      vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
        checking.resolve();
        await finish.promise;
        return send(...args);
      });
      const first = f.generate();
      await checking.promise;
      try {
        const reserved = JSON.parse(f.persisted()).jobs[0].job;
        const result = JSON.parse((await recover()).content[0].text);
        expect(result).toMatchObject({
          state: 'checking',
          transient: true,
          stopPolling: true,
          automaticRetryAllowed: false,
        });
        expect(result.retryAfterMs).toBeGreaterThan(0);
        expect(result.maxWaitMs).toBeGreaterThan(result.retryAfterMs);
        expect(result.maxWaitMs).toBeLessThanOrEqual(310000);
        expect(result.instruction).toMatch(/openh3_cloud_video_recover/);
        expect(JSON.stringify(result)).not.toContain(reserved.id);
        const elapsed = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(reserved.createdAt) + 311000);
        const last = JSON.parse((await recover()).content[0].text);
        expect(last.maxWaitMs).toBe(0);
        expect(last).not.toHaveProperty('retryAfterMs');
        expect(last.instruction).toMatch(/stop/i);
        expect(f.upstream).toHaveLength(0);
        finish.resolve();
        expectNotSent(await first, 'CLOUD_VIDEO_SUBMISSION_TIMEOUT');
        elapsed.mockRestore();
        expectNotSent(await recover(), 'CLOUD_VIDEO_SUBMISSION_TIMEOUT');
        expect(f.upstream).toHaveLength(0);
      } finally {
        finish.resolve();
        await first;
      }
    });

    it.each(['switch', 'invalid', 'stable'])(
      'never gives a concurrent caller a revocable ID during the final check (%s)',
      async (change) => {
        const f = await setup();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const broker = f.service().accountBroker;
        const send = broker.video.bind(broker);
        vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
          entered.resolve();
          await release.promise;
          return send(...args);
        });
        const first = f.generate();
        await entered.promise;
        const reserved = JSON.parse(f.persisted()).jobs[0].job;
        const saved = fs.readFileSync(f.defaults);
        try {
          const duplicate = await f.generate();
          const pending = JSON.parse(duplicate.content[0].text);
          expect(pending).toMatchObject({
            code: 'CLOUD_VIDEO_SUBMISSION_PENDING',
            transient: true,
            stopPolling: true,
            automaticRetryAllowed: false,
          });
          expect(pending).not.toHaveProperty('job');
          expect(pending).not.toHaveProperty('cloudVideoJobId');
          expect(duplicate.content[0].text).not.toContain(reserved.id);
          await expect(f.replay()).rejects.toThrow('CLOUD_VIDEO_SUBMISSION_PENDING');
          expect(() => f.service().job(reserved.id, f.conversationId)).toThrow('CLOUD_VIDEO_SUBMISSION_PENDING');
          if (change === 'switch') f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
          if (change === 'invalid') fs.writeFileSync(f.defaults, '{');
        } finally {
          release.resolve();
          await first;
        }
        const reply = await first;
        if (change === 'stable') {
          expect(reply.isError).not.toBe(true);
          expect(JSON.parse(reply.content[0].text).job.id).toBe(reserved.id);
          expect((await f.replay())?.id).toBe(reserved.id);
          await f.service().poll();
          expect(JSON.parse((await f.status(reserved.id)).content[0].text).job.status).toBe('succeeded');
          expect(f.upstream).toHaveLength(1);
        } else {
          expect(reply.isError).toBe(true);
          expect(reply.content[0].text).toContain(
            change === 'switch' ? 'CLOUD_MEDIA_SELECTION_CHANGED' : 'CLOUD_MEDIA_DEFAULT_INVALID'
          );
          expect(f.upstream).toHaveLength(0);
          expect(f.persisted()).toContain(f.submissionId);
          await expect(f.replay()).rejects.toThrow('CLOUD_VIDEO_SUBMISSION_NOT_SENT');
          if (change === 'invalid') fs.writeFileSync(f.defaults, saved);
          f.service().setAccountDefault('video', f.vid);
          const freshId = randomUUID();
          const retry = JSON.parse((await f.generate(freshId)).content[0].text);
          expect(retry.job.id).not.toBe(reserved.id);
          expect((await f.replay(freshId))?.id).toBe(retry.job.id);
          expect(f.upstream).toHaveLength(1);
        }
      }
    );

    it('blocks an overlapping changed selection even before the original lookup reaches the desktop', async () => {
      const f = await setup();
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      f.pauseNextChallenge(async () => {
        paused.resolve();
        await resume.promise;
      });
      const original = f.generate();
      await paused.promise;
      try {
        f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
        const duplicate = await f.generate(f.submissionId.toUpperCase());
        expect(duplicate.content[0].text).toContain('CLOUD_MEDIA_SELECTION_CHANGED');
        expect(f.upstream).toHaveLength(0);
      } finally {
        resume.resolve();
        await original;
      }
      expect((await original).content[0].text).toContain('CLOUD_MEDIA_SELECTION_CHANGED');
      expect(f.persisted()).not.toContain(f.submissionId);
      expect(f.upstream).toHaveLength(0);
    });

    it('does not submit to a different model if the duplicate is delayed before desktop replay', async () => {
      const f = await setup();
      const checking = Promise.withResolvers<void>();
      const finishCheck = Promise.withResolvers<void>();
      const connecting = Promise.withResolvers<void>();
      const finishConnection = Promise.withResolvers<void>();
      const broker = f.service().accountBroker;
      const send = broker.video.bind(broker);
      vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
        checking.resolve();
        await finishCheck.promise;
        return send(...args);
      });
      const first = f.generate();
      await checking.promise;
      f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
      const fetch = accountMediaChannel.accountMediaFetch;
      vi.spyOn(accountMediaChannel, 'accountMediaFetch').mockImplementationOnce(async (...args) => {
        connecting.resolve();
        await finishConnection.promise;
        return fetch(...args);
      });
      const duplicate = f.generate();
      await connecting.promise;
      finishCheck.resolve();
      const rejected = await first;
      finishConnection.resolve();
      const concurrent = await duplicate;
      expect(rejected.content[0].text).toContain('CLOUD_MEDIA_SELECTION_CHANGED');
      expect(f.upstream).toHaveLength(0);
      expectNotSent(concurrent);
      expect(concurrent.content[0].text).not.toContain('cloudVideoJobId');
      expectNotSent(await f.generate());
      const retry = await f.generate(randomUUID());
      expect(JSON.parse(retry.content[0].text).job.model).toBe('other-video');
      expect(f.upstream).toHaveLength(1);
    });

    it('does not turn a replay into a new paid call when withdrawal races runtime verification', async () => {
      const f = await setup();
      const checking = Promise.withResolvers<void>();
      const finishCheck = Promise.withResolvers<void>();
      const verifying = Promise.withResolvers<void>();
      const finishVerify = Promise.withResolvers<void>();
      const broker = f.service().accountBroker;
      const send = broker.video.bind(broker);
      vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
        checking.resolve();
        await finishCheck.promise;
        return send(...args);
      });
      const first = f.generate();
      await checking.promise;
      const verify = broker.verify.bind(broker);
      vi.spyOn(broker, 'verify').mockImplementationOnce(async (runtime) => {
        verifying.resolve();
        await finishVerify.promise;
        await verify(runtime);
      });
      f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
      const duplicate = f.generate();
      await verifying.promise;
      finishCheck.resolve();
      const rejected = await first;
      finishVerify.resolve();
      const concurrent = await duplicate;
      expect(rejected.content[0].text).toContain('CLOUD_MEDIA_SELECTION_CHANGED');
      expect(f.upstream).toHaveLength(0);
      expectNotSent(concurrent);
      expect(concurrent.content[0].text).not.toContain('cloudVideoJobId');
      expect(f.persisted()).toContain(f.submissionId);
    });

    it('withholds the reservation from the second lookup even if a grant check finishes after withdrawal', async () => {
      const f = await setup();
      const service = f.service();
      const broker = service.accountBroker;
      const resolve = service.resolveAccount.bind(service);
      const resolving = Promise.withResolvers<void>();
      const resolved = Promise.withResolvers<void>();
      vi.spyOn(service, 'resolveAccount').mockImplementationOnce(async (...args) => {
        const target = await resolve(...args);
        resolving.resolve();
        await resolved.promise;
        return target;
      });
      const duplicate = service.submitAccount(
        { conversationId: f.conversationId },
        { conversationId: f.conversationId, userId: 'system_default_user', token: 'valid' },
        f.submissionId,
        { prompt: 'replay miss', ...(version === 2 ? { mode: 'text_to_video' as const } : {}) },
        f.vid
      );
      await resolving.promise;
      const checking = Promise.withResolvers<void>();
      const finishCheck = Promise.withResolvers<void>();
      const send = broker.video.bind(broker);
      vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
        checking.resolve();
        await finishCheck.promise;
        return send(...args);
      });
      const first = f.generate();
      await checking.promise;
      const checkingGrant = Promise.withResolvers<void>();
      const finishGrant = Promise.withResolvers<void>();
      const checkGrant = broker.assertAccount.bind(broker);
      vi.spyOn(broker, 'assertAccount').mockImplementationOnce(async (target) => {
        checkingGrant.resolve();
        await finishGrant.promise;
        await checkGrant(target);
      });
      resolved.resolve();
      await checkingGrant.promise;
      fs.writeFileSync(f.defaults, '{');
      finishCheck.resolve();
      const rejected = await first;
      finishGrant.resolve();
      await expect(duplicate).rejects.toMatchObject({
        message: 'CLOUD_VIDEO_SUBMISSION_NOT_SENT',
        details: { state: 'not_sent', reason: 'CLOUD_MEDIA_DEFAULT_INVALID' },
      });
      expect(rejected.content[0].text).toContain('CLOUD_MEDIA_DEFAULT_INVALID');
      expect(f.upstream).toHaveLength(0);
      expect(f.persisted()).toContain(f.submissionId);
    });

    it.each(['once', 'until poll', 'until shutdown'])(
      'retries an unsent withdrawal when storage fails %s',
      async (outage) => {
        const f = await setup();
        const saved = fs.readFileSync(f.defaults);
        const broker = f.service().accountBroker;
        const send = broker.video.bind(broker);
        const rename = fs.renameSync;
        let failures = 0;
        let offline = false;
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (offline && path.basename(String(to)) === 'cloud-video.json') {
            failures++;
            if (outage === 'once') offline = false;
            throw Object.assign(new Error('withdrawal unavailable'), { code: 'ENOSPC' });
          }
          return rename(from, to);
        });
        vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
          offline = true;
          fs.writeFileSync(f.defaults, '{');
          return send(...args);
        });
        const rejected = await f.generate();
        expect(rejected.isError).toBe(true);
        expect(failures).toBeGreaterThan(0);
        expect(f.upstream).toHaveLength(0);
        fs.writeFileSync(f.defaults, saved);
        if (outage !== 'once') {
          await expect(f.replay()).rejects.toThrow('CLOUD_VIDEO_SUBMISSION_NOT_SENT');
          await f.service().poll();
          expect(f.upstream).toHaveLength(0);
          offline = false;
          if (outage === 'until poll') await f.service().poll();
          else f.service().close();
        }
        expect(f.persisted()).toContain(f.submissionId);
        f.reload();
        await expect(f.replay()).rejects.toThrow('CLOUD_VIDEO_SUBMISSION_NOT_SENT');
        expect(f.statusReads()).toBe(0);
        expectNotSent(await f.generate(), 'CLOUD_MEDIA_DEFAULT_INVALID');
        const freshId = randomUUID();
        const retry = JSON.parse((await f.generate(freshId)).content[0].text);
        expect(retry.job).toMatchObject({ status: 'queued', stage: 'queued' });
        await f.service().poll();
        f.reload();
        expect(await f.replay(freshId)).toMatchObject({ id: retry.job.id, status: 'succeeded' });
        expect(f.upstream).toHaveLength(1);
      }
    );

    it.each([false, true])(
      'restores proven refusals after restart (initial backup failure %s)',
      async (backupFailure) => {
        const f = await setup();
        const saved = fs.readFileSync(f.defaults);
        const broker = f.service().accountBroker;
        const send = broker.video.bind(broker);
        const rename = fs.renameSync;
        let offline = false;
        let backupOffline = backupFailure;
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (offline && backupOffline && path.basename(String(to)) === 'cloud-video-withdrawals.json')
            throw Object.assign(new Error('temporary backup outage'), { code: 'ENOSPC' });
          if (offline && path.basename(String(to)) === 'cloud-video.json')
            throw Object.assign(new Error('main file unavailable'), { code: 'EBUSY' });
          return rename(from, to);
        });
        const other = randomUUID();
        const accepted = await accountVideo({ prompt: 'other request' }, other);
        // Keep this control terminal so its own receipt write cannot mask the cleanup failure.
        await f.service().poll();
        expect(f.service().job(accepted.id, f.conversationId).status).toBe('succeeded');
        vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
          offline = true;
          fs.writeFileSync(f.defaults, '{');
          return send(...args);
        });
        const rejected = await f.generate();
        expect(rejected.content[0].text).toContain('CLOUD_MEDIA_DEFAULT_INVALID');
        expect(f.upstream).toHaveLength(1);
        const proofFile = path.join(path.dirname(f.defaults), 'cloud-video-withdrawals.json');
        if (backupFailure) {
          expect(fs.existsSync(proofFile)).toBe(false);
          backupOffline = false;
          await f.service().poll();
          expect(fs.existsSync(proofFile)).toBe(true);
        }
        const proof = fs.readFileSync(proofFile);
        f.reload(() => {
          // The service is gone before replacement of the main file can succeed.
          expect(f.persisted()).toContain(f.submissionId);
          offline = false;
          fs.writeFileSync(f.defaults, saved);
        });
        await expect(f.replay()).rejects.toThrow('CLOUD_VIDEO_SUBMISSION_NOT_SENT');
        expect(f.persisted()).toContain(f.submissionId);
        expect((await accountVideo({ prompt: 'existing' }, other)).id).toBe(accepted.id);
        expect(f.upstream).toHaveLength(1);
        const freshId = randomUUID();
        const retry = JSON.parse((await f.generate(freshId)).content[0].text);
        expect(retry.job.stage).toBe('queued');
        // Stale proof must never invalidate the next paid job or erase the original refusal.
        fs.writeFileSync(proofFile, proof);
        f.reload();
        expect((await f.replay(freshId))?.id).toBe(retry.job.id);
        expectNotSent(await f.generate(), 'CLOUD_MEDIA_DEFAULT_INVALID');
        expect(f.upstream).toHaveLength(2);
      }
    );

    it('keeps withdrawn identities scoped to the original session and never exposes a pollable ID', async () => {
      const f = await setup();
      const broker = f.service().accountBroker;
      const send = broker.video.bind(broker);
      vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
        f.service().setAccountDefault('video', null);
        return send(...args);
      });
      expectNotSent(await f.generate());
      f.reload();
      const [record] = JSON.parse(f.persisted()).jobs;
      expect(record).toMatchObject({
        withdrawalReason: 'CLOUD_MEDIA_SELECTION_CHANGED',
        job: { status: 'failed', stage: 'failed', submissionId: f.submissionId },
      });
      const recover = () => invoke('openh3_cloud_video_recover', { submissionId: f.submissionId.toUpperCase() });
      expectNotSent(await recover());
      f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
      expectNotSent(await f.generate(f.submissionId.toUpperCase()));
      vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'revoked');
      expect((await recover()).content[0].text).toContain('CLOUD_MEDIA_RUNTIME_REQUIRED');
      vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'valid');
      const requestId = randomUUID();
      f.service().bindAccount('video', f.vid, requestId, f.conversationId);
      const model = accountMediaId(f.vid.accountId, f.vid.modelId);
      f.setCreation({ requestId, kind: 'video', source: 'cloud', id: model });
      vi.stubEnv('OPENH3_CREATION_REQUEST_ID', requestId);
      vi.stubEnv('OPENH3_CREATION_KIND', 'video');
      vi.stubEnv('OPENH3_CREATION_SOURCE', 'cloud');
      vi.stubEnv('OPENH3_CREATION_MODEL', model);
      expect((await recover()).content[0].text).toContain('CLOUD_VIDEO_JOB_MISSING');
      expect((await f.generate()).content[0].text).toContain('CLOUD_VIDEO_SCOPE_MISMATCH');
      f.setCreation(undefined);
      for (const key of ['REQUEST_ID', 'KIND', 'SOURCE', 'MODEL']) vi.stubEnv('OPENH3_CREATION_' + key, '');
      f.relogin();
      expect((await recover()).content[0].text).toContain('CLOUD_MEDIA_ACCOUNT_CHANGED');
      expect((await f.generate()).content[0].text).toContain('CLOUD_MEDIA_ACCOUNT_CHANGED');
      expect(f.upstream).toEqual([]);
    });

    it.each(['before', 'after', 'late receipt'])(
      'closes a stalled check %s dispatch without a late send or re-billing',
      async (phase) => {
        const f = await setup();
        const broker = f.service().accountBroker;
        const send = broker.video.bind(broker);
        const paused = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        const dispatched = phase !== 'before';
        vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
          const receipt = dispatched ? await send(...args) : undefined;
          paused.resolve();
          await resume.promise;
          try {
            if (phase === 'after') throw new Error('lost receipt');
            return receipt ?? (await send(...args));
          } finally {
            finished.resolve();
          }
        });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const original = f
            .service()
            .submitAccount(
              { conversationId: f.conversationId },
              { conversationId: f.conversationId, userId: 'system_default_user', token: 'valid' },
              f.submissionId,
              { prompt: 'stalled', ...(version === 2 ? { mode: 'text_to_video' as const } : {}) },
              f.vid
            );
          const outcome = original.catch((error: unknown) => error);
          await paused.promise;
          await vi.advanceTimersByTimeAsync(311000);
          expect(f.service().updateIdle()).toBe(true);
          if (dispatched)
            expect(await outcome).toMatchObject({ status: 'failed', stage: 'failed', submissionUncertain: true });
          else
            expect(await outcome).toMatchObject({
              details: { state: 'not_sent', reason: 'CLOUD_VIDEO_SUBMISSION_TIMEOUT' },
            });
          resume.resolve();
          await finished.promise;
        } finally {
          resume.resolve();
          vi.useRealTimers();
        }
        const id = JSON.parse(f.persisted()).jobs[0].job.id;
        if (phase === 'late receipt')
          await vi.waitFor(() =>
            expect(f.service().job(id, f.conversationId)).toMatchObject({ status: 'queued', stage: 'queued' })
          );
        f.reload();
        if (phase === 'late receipt') {
          const recovered = JSON.parse(
            (await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId })).content[0].text
          );
          expect(recovered).toMatchObject({ cloudVideoJobId: id, stopPolling: false, job: { id, status: 'queued' } });
          expect(recovered.job.submissionUncertain).toBeFalsy();
          expect(recovered.job.error).toBeUndefined();
        } else if (dispatched)
          expect(JSON.parse((await f.generate()).content[0].text).job).toMatchObject({
            status: 'failed',
            submissionUncertain: true,
          });
        else expectNotSent(await f.generate(), 'CLOUD_VIDEO_SUBMISSION_TIMEOUT');
        expect(f.upstream).toHaveLength(dispatched ? 1 : 0);
        expect(f.statusReads()).toBe(0);
      }
    );

    it('never labels an interrupted reservation as still submitting after restart', async () => {
      const f = await setup();
      const rename = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (f.upstream.length && path.basename(String(to)) === 'cloud-video.json')
          throw new Error('lost receipt write');
        return rename(from, to);
      });
      expect((await f.generate()).isError).toBe(true);
      vi.mocked(fs.renameSync).mockRestore();
      const original = JSON.parse(f.persisted()).jobs[0].job;
      f.reload();
      const recovered = await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
      expect(JSON.parse(recovered.content[0].text)).toMatchObject({
        stopPolling: true,
        job: { id: original.id, status: 'failed', stage: 'failed', submissionUncertain: true },
      });
      const legacy = JSON.parse(f.persisted());
      legacy.jobs[0].job.stage = 'submitting';
      fs.writeFileSync(path.join(path.dirname(f.defaults), 'cloud-video.json'), JSON.stringify(legacy));
      f.reload();
      expect((await f.replay())?.stage).toBe('failed');
      expect(f.upstream).toHaveLength(1);
    });

    it.each(['status401', 'content401', 'status404', 'legacy-status401', 'failed'] as const)(
      'tracks an accepted receipt through %s without a second POST',
      async (scenario) => {
        const f = await setup();
        const { id } = JSON.parse((await f.generate()).content[0].text).job;
        const original = JSON.parse(f.persisted()).jobs[0];
        if (scenario === 'legacy-status401') {
          const old = JSON.parse(f.persisted());
          Object.assign(old.jobs[0].job, {
            status: 'failed',
            stage: 'failed',
            submissionUncertain: true,
            error: 'CLOUD_MEDIA_DEFAULT_INVALID',
          });
          fs.writeFileSync(path.join(path.dirname(f.defaults), 'cloud-video.json'), JSON.stringify(old));
          f.reload();
        }
        f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
        const download = scenario === 'content401';
        const failed = scenario === 'failed';
        const deny = () =>
          scenario === 'status404'
            ? Response.json({ code: 'CLOUD_MEDIA_JOB_NOT_FOUND' }, { status: 404 })
            : Response.json({ code: 'CLOUD_POLICY' }, { status: 403 }); // Core verifies the account after a supplier 401.
        f.onRead((operation, count) => {
          if (failed)
            return Response.json({ success: true, data: { job_id: original.job.remoteId, status: 'failed' } });
          if (count === 1 && operation === (download ? 'download' : 'status')) return deny();
        });
        await f.service().poll();
        const first = JSON.parse(f.persisted()).jobs[0];
        expect(first.account).toEqual(original.account);
        expect(first.job).toMatchObject({ id, remoteId: original.job.remoteId });
        if (failed) {
          expect(first.job).toMatchObject({ status: 'failed', error: 'CLOUD_VIDEO_GENERATION_FAILED' });
          expect(first.job.readIssue).toBeUndefined();
        } else {
          expect(first.job).toMatchObject({
            status: download ? 'running' : 'queued',
            stage: download ? 'downloading' : 'queued',
            readIssue: { operation: download ? 'download' : 'status', reason: 'retrying' },
          });
          expect(first.job.submissionUncertain).toBeFalsy();
        }
        const recover = () => invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
        for (const reply of [await recover(), await f.status(id), await f.generate()]) {
          const result = JSON.parse(reply.content[0].text);
          expect(result).toMatchObject({ cloudVideoJobId: id, stopPolling: failed, automaticRetryAllowed: false });
          expect(reply.content[0].text).not.toContain(original.job.remoteId);
          if (!failed) {
            expect(result.instruction).toMatch(/do not resubmit/i);
            expect(result.instruction).toMatch(download ? /download/i : /status/i);
          }
        }
        expect(f.statusReads()).toBe(1);
        expect(f.downloads()).toBe(download ? 1 : 0);
        f.reload();
        await f.service().poll();
        f.reload();
        const final = JSON.parse((await recover()).content[0].text);
        expect(final).toMatchObject({
          cloudVideoJobId: id,
          stopPolling: true,
          job: { id, status: failed ? 'failed' : 'succeeded' },
        });
        expect(final.job.readIssue).toBeUndefined();
        expect(f.statusReads()).toBe(failed || download ? 1 : 2);
        expect(f.downloads()).toBe(failed ? 0 : download ? 2 : 1);
        if (!failed) expect(fs.readFileSync(f.service().artifact(id, f.conversationId))).toEqual(f.mp4);
        expect(f.upstream).toEqual([expect.objectContaining({ model: f.vid.modelId, binding: 'grant-subject' })]);
      }
    );

    it.each(['status', 'download'] as const)(
      'bounds repeated %s failures across restarts and recovers read-only after stopping',
      async (operation) => {
        const f = await setup();
        const { id } = JSON.parse((await f.generate()).content[0].text).job;
        const recover = () => invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
        let offline = true;
        f.onRead((kind) =>
          kind === operation && offline ? Response.json({ code: 'CLOUD_TRANSPORT' }, { status: 503 }) : undefined
        );
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const reads = () => (operation === 'status' ? f.statusReads() : f.downloads());
        await f.service().poll();
        now += 2500;
        await f.service().poll();
        expect(reads()).toBe(2);
        f.reload();
        await f.service().poll();
        expect(reads()).toBe(2);
        for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]) {
          const count = reads();
          now += delay - 1;
          await f.service().poll();
          expect(reads()).toBe(count);
          now++;
          await f.service().poll();
          expect(reads()).toBe(count + 1);
        }
        now += 24 * 60 * 60 * 1000;
        await f.service().poll();
        f.reload();
        const count = reads();
        const stopped = JSON.parse((await f.status(id)).content[0].text);
        expect(stopped).toMatchObject({
          cloudVideoJobId: id,
          stopPolling: true,
          automaticRetryAllowed: false,
          job: { readIssue: { operation, reason: 'limit' } },
        });
        expect(stopped.instruction).toMatch(/openh3_cloud_video_recover/);
        expect(stopped.instruction).toMatch(/do not resubmit/i);
        await f.service().poll();
        await f.generate();
        expect(reads()).toBe(count);
        const unavailable = JSON.parse((await recover()).content[0].text);
        expect(unavailable.stopPolling).toBe(true);
        expect(reads()).toBe(count + 1);
        await f.service().poll();
        expect(reads()).toBe(count + 1);
        offline = false;
        now += 300000;
        const resumed = JSON.parse((await recover()).content[0].text);
        expect(resumed.job).toMatchObject({ id, status: 'succeeded' });
        expect(resumed.job.readIssue).toBeUndefined();
        expect(f.upstream).toHaveLength(1);
        expect(reads()).toBe(count + 2);
        if (operation === 'download') expect(f.statusReads()).toBe(1);
      }
    );

    it.each(['status', 'download'] as const)(
      'stops %s reads when the original authorization is gone',
      async (operation) => {
        const f = await setup();
        const { id } = JSON.parse((await f.generate()).content[0].text).job;
        f.onRead((kind) => {
          if (kind !== operation) return;
          f.relogin();
          return Response.json({ code: 'CLOUD_POLICY' }, { status: 403 });
        });
        await f.service().poll();
        f.reload();
        await f.service().poll();
        const record = JSON.parse(f.persisted()).jobs[0];
        expect(record.job).toMatchObject({
          id,
          remoteId: 'private-remote-receipt',
          readIssue: { operation, reason: 'authorization' },
        });
        expect(record.account.binding).toBe('grant-subject');
        for (const reply of [
          await f.status(id),
          await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId }),
          await f.generate(),
        ]) {
          expect(reply.isError).toBe(true);
          expect(reply.content[0].text).toContain('CLOUD_MEDIA_ACCOUNT_CHANGED');
          expect(reply.content[0].text).toMatch(/read-only/i);
          expect(reply.content[0].text).toMatch(/do not resubmit/i);
          expect(reply.content[0].text).not.toContain('private-remote-receipt');
        }
        expect(f.statusReads()).toBe(1);
        expect(f.downloads()).toBe(operation === 'download' ? 1 : 0);
        expect(f.upstream).toHaveLength(1);
      }
    );

    it.each(['before', 'during'] as const)(
      'keeps a paused receipt stopped when recovery is cancelled %s the desktop handshake',
      async (timing) => {
        const f = await setup();
        const { id } = JSON.parse((await f.generate()).content[0].text).job;
        f.onRead((operation) => (operation === 'download' ? new Response('bad') : undefined));
        await f.service().poll();
        f.onRead(undefined);
        f.reload();
        expect(f.service().job(id, f.conversationId).readIssue).toEqual({
          operation: 'download',
          reason: 'unavailable',
        });
        const lookup = vi.spyOn(f.service(), 'recoverVideo');
        const controller = new AbortController();
        if (timing === 'before') controller.abort();
        else f.pauseNextChallenge(async () => controller.abort());
        const stopped = await registered.get('openh3_cloud_video_recover')!(
          { submissionId: f.submissionId },
          { signal: controller.signal }
        );
        expect(stopped.isError).toBe(true);
        expect(JSON.parse(stopped.content[0].text)).toMatchObject({
          code: 'CLOUD_VIDEO_OBSERVATION_CANCELLED',
          stopPolling: true,
          automaticRetryAllowed: false,
        });
        expect(lookup).not.toHaveBeenCalled();
        await f.service().poll();
        expect(f.downloads()).toBe(1);
        const resumed = await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
        expect(JSON.parse(resumed.content[0].text).job).toMatchObject({ id, status: 'succeeded' });
        expect(f.statusReads()).toBe(1);
        expect(f.downloads()).toBe(2);
        expect(f.upstream).toHaveLength(1);
      }
    );

    it.each(['authorization', 'status', 'final verification', 'final grant'] as const)(
      'leaves a paused receipt stopped when the observer disconnects during %s',
      async (phase) => {
        const f = await setup();
        const { id } = JSON.parse((await f.generate()).content[0].text).job;
        const saved = JSON.parse(f.persisted());
        Object.assign(saved.jobs[0].job, {
          status: 'failed',
          stage: 'failed',
          error: 'CLOUD_VIDEO_READ_LIMIT',
          readIssue: { operation: 'status', reason: 'limit' },
        });
        fs.writeFileSync(path.join(path.dirname(f.defaults), 'cloud-video.json'), JSON.stringify(saved));
        f.reload();
        const lookup = vi.spyOn(f.service(), 'recoverVideo');
        const broker = f.service().accountBroker;
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const pause = () => {
          entered.resolve();
          return release.promise;
        };
        const finalCheck = phase === 'final verification' || phase === 'final grant';
        if (phase !== 'status') {
          const method = phase === 'final verification' ? 'verify' : 'assertAccount';
          const authorize = broker[method].bind(broker);
          const check = vi.spyOn(broker, method);
          if (finalCheck) {
            check.mockImplementationOnce(authorize);
            f.onRead((operation, count) =>
              operation === 'status' && count <= 2
                ? Response.json({ success: true, data: { job_id: saved.jobs[0].job.remoteId, status: 'in_progress' } })
                : undefined
            );
          }
          check.mockImplementationOnce(async (value) => {
            await authorize(value);
            await pause();
          });
        } else {
          const read = broker.status.bind(broker);
          vi.spyOn(broker, 'status').mockImplementationOnce(async (...args) => {
            const receipt = await read(...args);
            await pause();
            return receipt;
          });
        }
        const controller = new AbortController();
        const observation = registered.get('openh3_cloud_video_recover')!(
          { submissionId: f.submissionId },
          { signal: controller.signal }
        );
        await entered.promise;
        try {
          controller.abort();
          expect((await observation).isError).toBe(true);
          await vi.waitFor(() => expect(lookup.mock.calls[0][4]?.()).toBe(true));
          if (finalCheck) {
            await f.service().poll();
            expect(JSON.parse(f.persisted()).jobs[0].job.readIssue).toEqual({ operation: 'status', reason: 'limit' });
          }
        } finally {
          release.resolve();
          await lookup.mock.results[0].value;
        }
        await f.service().poll();
        expect(f.downloads()).toBe(0);
        expect(f.statusReads()).toBe(phase === 'authorization' ? 0 : 1);
        const resumed = await invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
        expect(JSON.parse(resumed.content[0].text).job).toMatchObject({
          id,
          status: finalCheck ? 'running' : 'succeeded',
        });
        await f.service().poll();
        expect(f.service().job(id, f.conversationId).status).toBe('succeeded');
        expect(f.statusReads()).toBe(finalCheck ? 3 : 1);
        expect(f.downloads()).toBe(1);
        expect(f.upstream).toHaveLength(1);
      }
    );

    it.each(['status', 'recover'] as const)(
      'ignores a late %s response after the user stops observation',
      async (kind) => {
        const f = await setup();
        const { id } = JSON.parse((await f.generate()).content[0].text).job;
        await f.service().poll();
        const controller = new AbortController();
        const read = accountMediaChannel.accountMediaFetch;
        vi.spyOn(accountMediaChannel, 'accountMediaFetch').mockImplementationOnce(async (...args) => {
          const response = await read(...args);
          const snapshot = await response.json();
          controller.abort();
          return Response.json(snapshot);
        });
        const result = await registered.get('openh3_cloud_video_' + kind)!(
          kind === 'status' ? { jobId: id, waitMs: 0 } : { submissionId: f.submissionId },
          { signal: controller.signal }
        );
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          code: 'CLOUD_VIDEO_OBSERVATION_CANCELLED',
          stopPolling: true,
        });
        expect(result.content[0].text).not.toContain('cloudVideoJobId');
        expect(f.service().job(id, f.conversationId).status).toBe('succeeded');
        expect(f.upstream).toHaveLength(1);
      }
    );

    it('downloads a completed POST receipt directly, even after restart', async () => {
      const f = await setup();
      f.onVideo(() =>
        Response.json({ success: true, data: { job_id: 'private-remote-receipt', status: 'completed' } })
      );
      const { id } = JSON.parse((await f.generate()).content[0].text).job;
      f.onRead((kind) =>
        kind === 'status' ? Response.json({ code: 'CLOUD_MEDIA_JOB_NOT_FOUND' }, { status: 404 }) : undefined
      );
      f.reload();
      await f.service().poll();
      expect(f.service().job(id, f.conversationId)).toMatchObject({ id, status: 'succeeded' });
      expect(f.statusReads()).toBe(0);
      expect(f.downloads()).toBe(1);
      expect(f.upstream).toHaveLength(1);
    });

    it('never restarts automatic download during a single explicit check of a stopped task', async () => {
      const f = await setup();
      const { id } = JSON.parse((await f.generate()).content[0].text).job;
      const saved = JSON.parse(f.persisted());
      Object.assign(saved.jobs[0].job, {
        status: 'failed',
        stage: 'failed',
        error: 'CLOUD_VIDEO_INVALID_MP4',
        downloadBytes: 3,
      });
      const file = path.join(path.dirname(f.defaults), 'cloud-video.json');
      fs.writeFileSync(file, JSON.stringify(saved));
      f.reload();
      await f.service().poll();
      expect(f.downloads()).toBe(0);
      let during = '';
      f.onRead((kind) => {
        if (kind === 'download') {
          during = f.persisted();
          return Response.json({ code: 'CLOUD_TRANSPORT' }, { status: 503 });
        }
      });
      const recover = () => invoke('openh3_cloud_video_recover', { submissionId: f.submissionId });
      const result = JSON.parse((await recover()).content[0].text);
      expect(result).toMatchObject({
        stopPolling: true,
        job: { id, readIssue: { operation: 'download', reason: 'unavailable' } },
      });
      expect(result.instruction).not.toMatch(/time limit/i);
      expect(f.downloads()).toBe(1);
      fs.writeFileSync(file, during);
      f.reload();
      await f.service().poll();
      expect(f.downloads()).toBe(1);
      f.onRead(undefined);
      expect(JSON.parse((await recover()).content[0].text).job).toMatchObject({ id, status: 'succeeded' });
      expect(f.downloads()).toBe(2);
      expect(f.statusReads()).toBe(0);
      expect(f.upstream).toHaveLength(1);
    });

    it.each(['CLOUD_VIDEO_HTTP_400', 'CLOUD_VIDEO_HTTP_422', 'CLOUD_VIDEO_HTTP_403', 'CLOUD_VIDEO_REMOTE_LOST'])(
      'reopens an older misclassified read failure %s once',
      async (error) => {
        const f = await setup();
        const { id } = JSON.parse((await f.generate()).content[0].text).job;
        const old = JSON.parse(f.persisted());
        Object.assign(old.jobs[0].job, { status: 'failed', stage: 'failed', error });
        fs.writeFileSync(path.join(path.dirname(f.defaults), 'cloud-video.json'), JSON.stringify(old));
        f.reload();
        await f.service().poll();
        f.reload();
        await f.service().poll();
        expect(f.service().job(id, f.conversationId).status).toBe('succeeded');
        expect(f.statusReads()).toBe(1);
        expect(f.upstream).toHaveLength(1);
      }
    );

    it('keeps a sent submission with a lost response deduplicated across replay and restart', async () => {
      const f = await setup();
      const broker = f.service().accountBroker;
      const send = broker.video.bind(broker);
      vi.spyOn(broker, 'video').mockImplementationOnce(async (...args) => {
        await send(...args);
        throw new Error('lost response');
      });
      const original = JSON.parse((await f.generate()).content[0].text).job;
      expect(original).toMatchObject({ status: 'failed', submissionUncertain: true });
      await f.service().poll();
      f.reload();
      expect(JSON.parse((await f.generate()).content[0].text).job).toEqual(original);
      expect(f.upstream).toHaveLength(1);
    });

    it('reads existing jobs in an ordinary video tool with corrupt defaults and still enforces the original grant', async () => {
      const f = await setup();
      const job = JSON.parse((await f.generate()).content[0].text).job;
      fs.writeFileSync(f.defaults, '{"video":"broken"}');
      const before = await f.status(job.id);
      expect(before.isError).not.toBe(true);
      expect(JSON.parse(before.content[0].text).job).toMatchObject({ id: job.id, status: 'queued' });
      await f.service().poll();
      const after = await f.status(job.id);
      expect(JSON.parse(after.content[0].text).job).toMatchObject({ id: job.id, status: 'succeeded' });
      expect(f.statusReads()).toBe(1);
      vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'revoked');
      expect((await f.status(job.id)).content[0].text).toContain('CLOUD_MEDIA_RUNTIME_REQUIRED');
      vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'valid');
      vi.stubEnv('OPENH3_CONVERSATION_ID', 'another-chat');
      expect((await f.status(job.id)).content[0].text).toContain('CLOUD_VIDEO_SCOPE_MISMATCH');
      vi.stubEnv('OPENH3_CONVERSATION_ID', f.conversationId);
      f.relogin();
      expect((await f.status(job.id)).content[0].text).toContain('CLOUD_MEDIA_ACCOUNT_CHANGED');
      expect(f.upstream).toHaveLength(1);
    });
  });

  it.each(
    (['image', 'video'] as const).flatMap((kind) =>
      ([1, 2] as const).flatMap((version) =>
        (['switch', 'reselect'] as const).flatMap((change) =>
          (version === 1 ? ['health'] : ['catalog', 'health']).map((phase) => ({ kind, version, change, phase }))
        )
      )
    )
  )(
    'rejects $kind v$version selection changes during final broker $phase ($change)',
    async ({ kind, version, change, phase }) => {
      let intercept: ((route: string) => void) | undefined;
      const f = await fixture(
        version === 2
          ? [
              { model_id: 'img-fixture', display_name: 'Image A', kind: 'image', modes: ['text_to_image'] },
              { model_id: 'other-image', display_name: 'Image B', kind: 'image', modes: ['text_to_image'] },
              { model_id: 'vid-fixture', display_name: 'Video A', kind: 'video', modes: ['text_to_video'] },
              { model_id: 'other-video', display_name: 'Video B', kind: 'video', modes: ['text_to_video'] },
            ]
          : undefined,
        (route) => intercept?.(route)
      );
      await import('@/process/resources/builtinMcp/imageGenServer');
      await import('@/process/resources/builtinMcp/videoMediaServer');
      const target = kind === 'image' ? f.ref : f.vid;
      f.service().setAccountDefault(kind, target);
      let catalogs = 0;
      let changed = false;
      intercept = (route) => {
        if (route.endsWith('media-models-v2')) catalogs++;
        if (!changed && (phase === 'catalog' ? catalogs === 2 : route === '/health')) {
          changed = true;
          f.service().setAccountDefault(kind, change === 'reselect' ? target : { ...target, modelId: 'other-' + kind });
        }
      };
      const submissionId = randomUUID();
      const reply =
        kind === 'image'
          ? await invoke('openh3_image_generation', { prompt: 'keep invocation selection' })
          : await invoke('openh3_cloud_video_generate', {
              input: { prompt: 'keep invocation selection' },
              submissionId,
            });
      expect(changed).toBe(true);
      expect(reply).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('CLOUD_MEDIA_SELECTION_CHANGED') }],
      });
      expect(f.upstream).toHaveLength(0);
      if (kind === 'video') {
        expect(f.persisted()).toContain(submissionId);
        intercept = undefined;
        expect(
          (await invoke('openh3_cloud_video_generate', { input: { prompt: 'original' }, submissionId })).content[0].text
        ).toContain('CLOUD_VIDEO_SUBMISSION_NOT_SENT');
        const retry = await invoke('openh3_cloud_video_generate', {
          input: { prompt: 'confirmed fresh invocation' },
          submissionId: randomUUID(),
        });
        expect(retry.isError).not.toBe(true);
        expect(JSON.parse(retry.content[0].text).job).toMatchObject({ status: 'queued', stage: 'queued' });
        expect(f.upstream).toHaveLength(1);
      }
    }
  );
  it.each([1, 2])(
    'keeps the first v%s image choice while the signed context handshake is in flight',
    async (version) => {
      const f = await fixture(
        version === 2
          ? [
              { model_id: 'img-fixture', display_name: 'Image A', kind: 'image', modes: ['text_to_image'] },
              { model_id: 'other-image', display_name: 'Image B', kind: 'image', modes: ['text_to_image'] },
            ]
          : undefined
      );
      await import('@/process/resources/builtinMcp/imageGenServer');
      f.service().setAccountDefault('image', f.ref);
      const challenge = f.service().challenge.bind(f.service());
      let changed = false;
      vi.spyOn(f.service(), 'challenge').mockImplementationOnce((...args) => {
        const proof = challenge(...args);
        f.service().setAccountDefault('image', { ...f.ref, modelId: 'other-image' });
        changed = true;
        return proof;
      });
      const result = await invoke('openh3_image_generation', { prompt: 'keep the first image choice' });
      expect(changed).toBe(true);
      expect(result).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('CLOUD_MEDIA_SELECTION_CHANGED') }],
      });
      expect(f.upstream).toHaveLength(0);
    }
  );
  it.each([1, 2])(
    'keeps the first v%s video marker when another process commits before the first read returns',
    async (version) => {
      const f = await fixture(
        version === 2
          ? [
              { model_id: 'vid-fixture', display_name: 'Video A', kind: 'video', modes: ['text_to_video'] },
              { model_id: 'other-video', display_name: 'Video B', kind: 'video', modes: ['text_to_video'] },
            ]
          : undefined
      );
      await import('@/process/resources/builtinMcp/videoMediaServer');
      f.service().setAccountDefault('video', f.vid);
      const file = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile;
      const read = fs.readFileSync;
      let changed = false;
      let writing = false;
      const markers: string[] = [];
      const replacement = vi
        .spyOn(fs, 'readFileSync')
        .mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
          const value = read(...args);
          if (!writing && String(args[0]) === file && new Error().stack?.includes('accountMediaChannel.ts')) {
            markers.push(JSON.parse(value.toString()).video);
            if (!changed) {
              changed = true;
              writing = true;
              f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
              writing = false;
            }
          }
          return value;
        });
      syncBuiltinESMExports();
      const result = await invoke('openh3_cloud_video_generate', {
        input: { prompt: 'keep the first video choice' },
        submissionId: randomUUID(),
      });
      replacement.mockRestore();
      syncBuiltinESMExports();
      expect(changed).toBe(true);
      expect(markers[0]).not.toBe(JSON.parse(fs.readFileSync(file, 'utf8')).video);
      expect(result).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('CLOUD_MEDIA_SELECTION_CHANGED') }],
      });
      expect(f.upstream).toHaveLength(0);
    }
  );
  it.each([1, 2])(
    'rejects an image v%s marker reselection during the final paid-request handshake',
    async (version) => {
      const f = await fixture(
        version === 2
          ? [{ model_id: 'img-fixture', display_name: 'Image', kind: 'image', modes: ['text_to_image'] }]
          : undefined
      );
      await import('@/process/resources/builtinMcp/imageGenServer');
      f.service().setAccountDefault('image', f.ref);
      const request = accountMediaChannel.accountMediaFetch;
      vi.spyOn(accountMediaChannel, 'accountMediaFetch').mockImplementation(async (...args) => {
        if (args[0].endsWith('account-image')) f.service().setAccountDefault('image', f.ref);
        return request(...args);
      });
      const result = await invoke('openh3_image_generation', { prompt: 'same target, different selection' });
      expect(result).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('CLOUD_MEDIA_SELECTION_CHANGED') }],
      });
      expect(f.upstream).toHaveLength(0);
    }
  );
  it('starts with invalid defaults and recovers the original durable account job', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const accepted = await accountVideo({ prompt: 'accepted before restart' }, submissionId);
    const file = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile;
    fs.writeFileSync(file, '{"video":"malformed-marker"}');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => f.reload()).not.toThrow();
    expect(f.service().job(accepted.id, f.conversationId).id).toBe(accepted.id);
    expect((await accountVideo({ prompt: 'recover' }, submissionId)).id).toBe(accepted.id);
    await expect(accountVideo({ prompt: 'new paid request' }, randomUUID())).rejects.toThrow(
      'CLOUD_MEDIA_DEFAULT_INVALID'
    );
    expect(warning).toHaveBeenCalledWith('CLOUD_MEDIA_RECOVERY_INDEX_READ_FAILED');
    fs.writeFileSync(file, '{}');
    await f.service().poll();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).recoverableVideoConversations).toEqual([f.conversationId]);
    expect(f.service().job(accepted.id, f.conversationId).status).toBe('succeeded');
    expect(f.upstream).toHaveLength(1);
  });
  it('continues after the first recovery-index replacement fails without stranding the reserved UUID', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const file = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile;
    const rename = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === file && !failed) {
        failed = true;
        throw Object.assign(new Error('index replacement failed'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const accepted = await accountVideo({ prompt: 'writable main store' }, submissionId);
    expect(failed).toBe(true);
    expect(accepted).toMatchObject({ status: 'queued', stage: 'queued' });
    expect(JSON.parse(f.persisted()).jobs[0].job).toMatchObject({
      id: accepted.id,
      remoteId: 'private-remote-receipt',
      status: 'queued',
      stage: 'queued',
    });
    expect(warning).toHaveBeenCalledWith('CLOUD_MEDIA_RECOVERY_INDEX_WRITE_FAILED');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).recoverableVideoConversations).toEqual([f.conversationId]);
    expect((await accountVideo({ prompt: 'same UUID' }, submissionId)).id).toBe(accepted.id);
    await f.service().poll();
    f.reload();
    expect((await accountVideo({ prompt: 'recover after restart' }, submissionId)).status).toBe('succeeded');
    expect(f.upstream).toHaveLength(1);
  });
  it('keeps an accepted remote receipt when the recovery index becomes invalid during upstream acceptance', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const file = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile;
    const video = f.service().accountBroker.video.bind(f.service().accountBroker);
    vi.spyOn(f.service().accountBroker, 'video').mockImplementationOnce(async (...args) => {
      const remote = await video(...args);
      fs.writeFileSync(file, '{"video":"malformed-marker"}');
      return remote;
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const accepted = await accountVideo({ prompt: 'already accepted upstream' }, submissionId);
    expect(accepted).toMatchObject({ status: 'queued', stage: 'queued' });
    expect(JSON.parse(f.persisted()).jobs[0].job).toMatchObject({
      id: accepted.id,
      remoteId: 'private-remote-receipt',
      status: 'queued',
      stage: 'queued',
    });
    expect(warning).toHaveBeenCalledWith('CLOUD_MEDIA_RECOVERY_INDEX_READ_FAILED');
    expect((await accountVideo({ prompt: 'recover' }, submissionId)).id).toBe(accepted.id);
    await f.service().poll();
    expect(f.statusReads()).toBe(1);
    expect(f.service().job(accepted.id, f.conversationId).status).toBe('succeeded');
    fs.writeFileSync(file, '{}');
    await f.service().poll();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).recoverableVideoConversations).toEqual([f.conversationId]);
    f.reload();
    expect((await accountVideo({ prompt: 'recover after restart' }, submissionId)).status).toBe('succeeded');
    expect(f.upstream).toHaveLength(1);
  });
  it('keeps an accepted remote receipt when its recovery-index writeback fails', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const file = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile;
    const video = f.service().accountBroker.video.bind(f.service().accountBroker);
    let received = false;
    vi.spyOn(f.service().accountBroker, 'video').mockImplementationOnce(async (...args) => {
      const remote = await video(...args);
      const { video: marker } = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ video: marker }));
      received = true;
      return remote;
    });
    const rename = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (received && String(to) === file && !failed) {
        failed = true;
        throw Object.assign(new Error('index receipt writeback failed'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const accepted = await accountVideo({ prompt: 'accepted before index writeback' }, submissionId);
    expect(failed).toBe(true);
    expect(accepted).toMatchObject({ status: 'queued', stage: 'queued' });
    expect(JSON.parse(f.persisted()).jobs[0].job).toMatchObject({
      id: accepted.id,
      remoteId: 'private-remote-receipt',
      status: 'queued',
      stage: 'queued',
    });
    expect(warning).toHaveBeenCalledWith('CLOUD_MEDIA_RECOVERY_INDEX_WRITE_FAILED');
    expect((await accountVideo({ prompt: 'recover' }, submissionId)).id).toBe(accepted.id);
    await f.service().poll();
    expect(f.statusReads()).toBe(1);
    expect(f.service().job(accepted.id, f.conversationId).status).toBe('succeeded');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).recoverableVideoConversations).toEqual([f.conversationId]);
    f.reload();
    expect((await accountVideo({ prompt: 'recover after restart' }, submissionId)).status).toBe('succeeded');
    expect(f.upstream).toHaveLength(1);
  });
  it('retries the original UUID after a main-store reservation failure without making an unpaid placeholder', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const file = path.join(
      path.dirname(JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile),
      'cloud-video.json'
    );
    const rename = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === file && !failed) {
        failed = true;
        throw Object.assign(new Error('main reservation failed'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    await expect(accountVideo({ prompt: 'reserve first' }, submissionId)).rejects.toThrow();
    expect(failed).toBe(true);
    expect(f.upstream).toHaveLength(0);
    expect(f.persisted()).not.toContain(submissionId);
    const accepted = await accountVideo({ prompt: 'retry same UUID' }, submissionId);
    expect(accepted).toMatchObject({ status: 'queued', stage: 'queued' });
    expect(f.upstream).toHaveLength(1);
  });
  it('keeps the in-memory remote receipt when the main-store receipt write fails and repairs it by polling', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const file = path.join(
      path.dirname(JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile),
      'cloud-video.json'
    );
    const rename = fs.renameSync;
    let writes = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === file && ++writes === 2) {
        throw Object.assign(new Error('main receipt failed'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    await expect(accountVideo({ prompt: 'accepted remote' }, submissionId)).rejects.toThrow();
    expect(f.upstream).toHaveLength(1);
    expect(JSON.parse(f.persisted()).jobs[0].job.stage).toBe('submitting');
    const recovered = await accountVideo({ prompt: 'recover receipt' }, submissionId);
    expect(recovered).toMatchObject({ status: 'queued', stage: 'queued' });
    expect(recovered).not.toHaveProperty('error');
    await f.service().poll();
    expect(f.statusReads()).toBe(1);
    expect(f.service().job(recovered.id, f.conversationId).status).toBe('succeeded');
    f.reload();
    expect((await accountVideo({ prompt: 'recover after repair' }, submissionId)).status).toBe('succeeded');
    expect(f.upstream).toHaveLength(1);
  });
  it('omits adjustment instructions when the accepted video needed no parameter changes', async () => {
    const f = await fixture();
    await import('@/process/resources/builtinMcp/videoMediaServer');
    f.service().setAccountDefault('video', f.vid);
    const result = await invoke('openh3_cloud_video_generate', {
      input: { prompt: 'exact parameters' },
      submissionId: randomUUID(),
    });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text)).not.toHaveProperty('instruction');
    expect(JSON.parse(result.content[0].text).job.mediaAdjustments).toEqual([]);
    expect(f.upstream).toHaveLength(1);
  });
  it.each(
    [1, 2].flatMap((version) =>
      (['tool', 'http', 'service'] as const).flatMap((entry) =>
        (['switch', 'clear', 'reselect'] as const).map((change) => ({ version, entry, change }))
      )
    )
  )(
    'rejects a v$version video default changed during replay verification at the $entry entry ($change)',
    async ({ version, entry, change }) => {
      const f = await fixture(
        version === 2
          ? [
              { model_id: 'vid-fixture', display_name: 'Video A', kind: 'video', modes: ['text_to_video'] },
              { model_id: 'other-video', display_name: 'Video B', kind: 'video', modes: ['text_to_video'] },
            ]
          : undefined
      );
      await import('@/process/resources/builtinMcp/videoMediaServer');
      f.service().setAccountDefault('video', f.vid);
      const verify = f.service().accountBroker.verify.bind(f.service().accountBroker);
      vi.spyOn(f.service().accountBroker, 'verify').mockImplementationOnce(async (runtime) => {
        await verify(runtime);
        f.service().setAccountDefault(
          'video',
          change === 'clear' ? null : { ...f.vid, modelId: change === 'switch' ? 'other-video' : f.vid.modelId }
        );
      });
      if (entry === 'tool') {
        const result = await invoke('openh3_cloud_video_generate', {
          input: { prompt: 'keep video A' },
          submissionId: randomUUID(),
        });
        expect(result).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining('CLOUD_MEDIA_SELECTION_CHANGED') }],
        });
      } else if (entry === 'http') {
        const result = await f.rawApi(
          'video',
          JSON.stringify({
            conversationId: f.conversationId,
            submissionId: randomUUID(),
            input: { prompt: 'keep video A' },
          })
        );
        expect(result.status).toBe(400);
        expect(await result.json()).toEqual({ error: 'CLOUD_MEDIA_SELECTION_CHANGED' });
      } else {
        await expect(
          f
            .service()
            .submitAccount(
              { conversationId: f.conversationId },
              { conversationId: f.conversationId, userId: 'system_default_user', token: 'valid' },
              randomUUID(),
              { prompt: 'keep video A' }
            )
        ).rejects.toThrow('CLOUD_MEDIA_SELECTION_CHANGED');
      }
      expect(f.upstream).toHaveLength(0);
    }
  );
  it('recovers the original account task even when its default changes during replay verification', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const accepted = await accountVideo({ prompt: 'accepted' }, submissionId);
    const verify = f.service().accountBroker.verify.bind(f.service().accountBroker);
    vi.spyOn(f.service().accountBroker, 'verify').mockImplementationOnce(async (runtime) => {
      await verify(runtime);
      f.service().setAccountDefault('video', null);
    });
    expect((await accountVideo({ prompt: 'recover' }, submissionId)).id).toBe(accepted.id);
    const replay = await f.rawApi(
      'video',
      JSON.stringify({
        conversationId: f.conversationId,
        submissionId,
        expectedDefaultMarker: randomUUID(),
        expectedTarget: { ...f.vid, modelId: 'other-video' },
        input: { prompt: 'recover with stale selection' },
      })
    );
    expect(replay.status).toBe(202);
    expect((await replay.json()).id).toBe(accepted.id);
    expect(f.upstream).toHaveLength(1);
  });
  it.each([1, 2])('pins the v%s entry marker through the final paid-request handshake', async (version) => {
    const f = await fixture(
      version === 2
        ? [{ model_id: 'vid-fixture', display_name: 'Video', kind: 'video', modes: ['text_to_video'] }]
        : undefined
    );
    f.service().setAccountDefault('video', f.vid);
    const fetch = accountMediaChannel.accountMediaFetch;
    vi.spyOn(accountMediaChannel, 'accountMediaFetch').mockImplementation(async (...args) => {
      if (args[0].endsWith('account-video')) {
        await Promise.resolve();
        f.service().setAccountDefault('video', f.vid);
      }
      return fetch(...args);
    });
    await expect(accountVideo({ prompt: 'keep entry marker' }, randomUUID())).rejects.toThrow(
      'CLOUD_MEDIA_SELECTION_CHANGED'
    );
    expect(f.upstream).toHaveLength(0);
  });
  it('does not treat another media selection or a recovery-index update as a video selection change', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const verify = f.service().accountBroker.verify.bind(f.service().accountBroker);
    vi.spyOn(f.service().accountBroker, 'verify').mockImplementationOnce(async (runtime) => {
      await verify(runtime);
      f.service().setAccountDefault('image', f.ref);
    });
    expect((await accountVideo({ prompt: 'same video' }, randomUUID())).status).toBe('queued');
    expect(f.upstream).toHaveLength(1);
  });
  it.each(
    [1, 2].flatMap((version) => (['switch', 'clear', 'reselect'] as const).map((change) => ({ version, change })))
  )(
    'pins the tool entry marker across the v$version context handshake after a replay miss ($change)',
    async ({ version, change }) => {
      const f = await fixture(
        version === 2
          ? [
              { model_id: 'vid-fixture', display_name: 'Video A', kind: 'video', modes: ['text_to_video'] },
              { model_id: 'other-video', display_name: 'Video B', kind: 'video', modes: ['text_to_video'] },
            ]
          : undefined
      );
      f.service().setAccountDefault('video', f.vid);
      const fetch = accountMediaChannel.accountMediaFetch;
      vi.spyOn(accountMediaChannel, 'accountMediaFetch').mockImplementation(async (...args) => {
        if (args[0].endsWith('account-context')) {
          await Promise.resolve();
          f.service().setAccountDefault(
            'video',
            change === 'clear' ? null : { ...f.vid, modelId: change === 'switch' ? 'other-video' : f.vid.modelId }
          );
        }
        return fetch(...args);
      });
      await expect(accountVideo({ prompt: 'keep entry selection' }, randomUUID())).rejects.toThrow(
        'CLOUD_MEDIA_SELECTION_CHANGED'
      );
      expect(f.upstream).toHaveLength(0);
    }
  );
  it.each([3, 16])(
    'returns only the accepted adjustments for concurrent UUID replies (winner %ss)',
    async (duration) => {
      const f = await fixture([
        {
          model_id: 'vid-fixture',
          display_name: 'Video',
          kind: 'video',
          modes: ['text_to_video'],
          duration: { default_seconds: 5, min_seconds: 1, max_seconds: 8 },
        },
      ]);
      await import('@/process/resources/builtinMcp/videoMediaServer');
      f.service().setAccountDefault('video', f.vid);
      const firstReady = Promise.withResolvers<void>();
      const secondReady = Promise.withResolvers<void>();
      const firstRelease = Promise.withResolvers<void>();
      const secondRelease = Promise.withResolvers<void>();
      const resolve = f.service().resolveAccount.bind(f.service());
      let resolutions = 0;
      vi.spyOn(f.service(), 'resolveAccount').mockImplementation(async (...args) => {
        const call = ++resolutions;
        if (call === 2) {
          firstReady.resolve();
          await firstRelease.promise;
        }
        if (call === 4) {
          secondReady.resolve();
          await secondRelease.promise;
        }
        return resolve(...args);
      });
      const submissionId = randomUUID();
      const first = invoke('openh3_cloud_video_generate', { input: { prompt: 'winner', duration }, submissionId });
      await firstReady.promise;
      const second = invoke('openh3_cloud_video_generate', {
        input: { prompt: 'loser', duration: duration === 3 ? 16 : 3 },
        submissionId,
      });
      await secondReady.promise;
      firstRelease.resolve();
      const accepted = JSON.parse((await first).content[0].text);
      secondRelease.resolve();
      const duplicate = JSON.parse((await second).content[0].text);
      const seconds = Math.min(duration, 8);
      const adjustments = duration === 3 ? [] : [{ field: 'seconds', requested: 16, used: 8 }];
      expect(duplicate.job.id).toBe(accepted.job.id);
      expect(f.upstream).toEqual([
        { binding: 'grant-subject', model: f.vid.modelId, prompt: 'winner', mode: 'text_to_video', seconds },
      ]);
      for (const result of [accepted, duplicate]) {
        expect(result.job.mediaParameters.seconds).toBe(seconds);
        expect(result.adjustments ?? []).toEqual(adjustments);
      }
      for (const result of [accepted, duplicate]) expect(result.job.mediaAdjustments).toEqual(adjustments);
      expect(JSON.parse(f.persisted()).jobs[0].job.mediaAdjustments).toEqual(adjustments);
      f.reload();
      const replay = await accountVideo({ prompt: 'changed', duration: 1 }, submissionId);
      expect(replay.mediaAdjustments).toEqual(adjustments);
      expect(f.upstream).toHaveLength(1);
    }
  );
  it('rebuilds a read-only recovery MCP after clearing the default and preserves scoped runtime/account checks', async () => {
    cleanup.push(() => {
      vi.resetModules();
      registered.clear();
      toolSchemas.clear();
    });
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const accepted = await accountVideo({ prompt: 'accepted' }, submissionId);
    f.service().setAccountDefault('video', null);
    f.reload();
    const descriptor = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!);
    expect(JSON.parse(fs.readFileSync(descriptor.defaultsFile, 'utf8'))).toEqual({
      recoverableVideoConversations: [f.conversationId],
    });
    vi.stubEnv('OPENH3_MEDIA_ACCOUNT_ONLY', '1');
    vi.stubEnv('OPENH3_MEDIA_RECOVERY_ONLY', '1');
    vi.resetModules();
    registered.clear();
    toolSchemas.clear();
    await import('@/process/resources/builtinMcp/videoMediaServer');
    expect([...registered.keys()].sort()).toEqual([
      'aionui_cloud_video_recover',
      'aionui_cloud_video_status',
      'openh3_cloud_video_recover',
      'openh3_cloud_video_status',
    ]);
    const catalog = vi.spyOn(f.service().accountBroker, 'catalog').mockRejectedValue(new Error('catalog offline'));
    const reply = await invoke('openh3_cloud_video_recover', { submissionId });
    expect(reply.isError).not.toBe(true);
    expect(JSON.parse(reply.content[0].text).job.id).toBe(accepted.id);
    const status = await invoke('openh3_cloud_video_status', { jobId: accepted.id, waitMs: 0 });
    expect(status.isError).not.toBe(true);
    expect(JSON.parse(status.content[0].text).job).toMatchObject({ id: accepted.id, status: 'queued' });
    expect(await invoke('aionui_cloud_video_recover', { submissionId: randomUUID() })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_VIDEO_JOB_MISSING') }],
    });
    vi.stubEnv('OPENH3_CONVERSATION_ID', 'another-chat');
    expect(await invoke('openh3_cloud_video_recover', { submissionId })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_RUNTIME_REQUIRED') }],
    });
    vi.stubEnv('OPENH3_CONVERSATION_ID', f.conversationId);
    vi.stubEnv('OPENH3_USER_ID', 'other-user');
    expect(await invoke('openh3_cloud_video_recover', { submissionId })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_RUNTIME_REQUIRED') }],
    });
    vi.stubEnv('OPENH3_USER_ID', 'system_default_user');
    vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'revoked');
    expect(await invoke('openh3_cloud_video_recover', { submissionId })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_RUNTIME_REQUIRED') }],
    });
    vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'valid');
    f.relogin();
    expect(await invoke('openh3_cloud_video_recover', { submissionId })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_ACCOUNT_CHANGED') }],
    });
    expect(catalog).not.toHaveBeenCalled();
    expect(f.upstream).toHaveLength(1);
  });
  it('rebuilds the recovery index from historical tasks without inventing historical adjustments', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const accepted = await accountVideo({ prompt: 'old task' }, submissionId);
    const descriptor = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!);
    const stateFile = path.join(path.dirname(descriptor.defaultsFile), 'cloud-video.json');
    const state = JSON.parse(f.persisted());
    delete state.jobs[0].job.mediaAdjustments;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    fs.writeFileSync(descriptor.defaultsFile, '{}');
    f.reload();
    const recovered = await accountVideo({ prompt: 'recover', duration: 100 }, submissionId);
    expect(recovered.id).toBe(accepted.id);
    expect(recovered).not.toHaveProperty('mediaAdjustments');
    expect(JSON.parse(fs.readFileSync(descriptor.defaultsFile, 'utf8'))).toEqual({
      recoverableVideoConversations: [f.conversationId],
    });
    expect(f.upstream).toHaveLength(1);
  });
  it.each(['tool', 'http', 'mcp'] as const)(
    'recovers accepted tasks before malformed current defaults at the %s entry',
    async (entry) => {
      const f = await fixture();
      f.service().setAccountDefault('video', f.vid);
      const submissionId = randomUUID();
      const accepted = await accountVideo({ prompt: 'accepted' }, submissionId);
      if (entry === 'mcp') {
        vi.resetModules();
        registered.clear();
        await import('@/process/resources/builtinMcp/videoMediaServer');
        cleanup.push(() => {
          vi.resetModules();
          registered.clear();
          toolSchemas.clear();
        });
      }
      const descriptor = JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!);
      fs.writeFileSync(descriptor.defaultsFile, '{"video":"malformed-marker"}');
      if (entry === 'tool') {
        expect((await accountVideo({ prompt: 'recover' }, submissionId)).id).toBe(accepted.id);
        await expect(accountVideo({ prompt: 'new' }, randomUUID())).rejects.toThrow('CLOUD_MEDIA_DEFAULT_INVALID');
      } else if (entry === 'mcp') {
        const replay = await invoke('openh3_cloud_video_generate', { submissionId, input: { prompt: 'recover' } });
        expect(replay.isError).not.toBe(true);
        expect(JSON.parse(replay.content[0].text).job.id).toBe(accepted.id);
        expect(
          await invoke('openh3_cloud_video_generate', { submissionId: randomUUID(), input: { prompt: 'new' } })
        ).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining('CLOUD_MEDIA_DEFAULT_INVALID') }],
        });
      } else {
        const replay = await f.rawApi(
          'video',
          JSON.stringify({ conversationId: f.conversationId, submissionId, input: { prompt: 'recover' } })
        );
        expect(replay.status).toBe(202);
        expect((await replay.json()).id).toBe(accepted.id);
        const miss = await f.rawApi(
          'video',
          JSON.stringify({ conversationId: f.conversationId, submissionId: randomUUID(), input: { prompt: 'new' } })
        );
        expect(miss.status).toBe(400);
        expect(await miss.json()).toEqual({ error: 'CLOUD_MEDIA_DEFAULT_INVALID' });
      }
      expect(f.upstream).toHaveLength(1);
    }
  );
  it.each(
    [1, 2].flatMap((version) =>
      (['image', 'video'] as const).flatMap((kind) =>
        (['switch', 'clear'] as const).map((change) => ({ version, kind, change }))
      )
    )
  )('pins ordinary $kind v$version context when the default changes ($change)', async ({ version, kind, change }) => {
    const f = await fixture(
      version === 2
        ? [
            { model_id: 'img-fixture', display_name: 'Image', kind: 'image', modes: ['text_to_image'] },
            { model_id: 'vid-fixture', display_name: 'Video', kind: 'video', modes: ['text_to_video'] },
          ]
        : undefined
    );
    const target = kind === 'image' ? f.ref : f.vid;
    f.service().setAccountDefault(kind, target);
    const original = f.service().accountBroker.catalog.bind(f.service().accountBroker);
    vi.spyOn(f.service().accountBroker, 'catalog').mockImplementationOnce(async (selected) => {
      const catalog = await original(selected);
      f.service().setAccountDefault(kind, change === 'clear' ? null : { ...target, modelId: 'other-model' });
      return catalog;
    });
    await expect(
      kind === 'image'
        ? accountImage('keep the selected model')
        : accountVideo({ prompt: 'keep the selected model' }, randomUUID())
    ).rejects.toThrow('CLOUD_MEDIA_SELECTION_CHANGED');
    expect(f.upstream).toHaveLength(0);
  });
  it('does not fall through to a configured image provider after the account default is cleared', async () => {
    const f = await fixture([
      { model_id: 'img-fixture', display_name: 'Image', kind: 'image', modes: ['text_to_image'] },
    ]);
    await import('@/process/resources/builtinMcp/imageGenServer');
    vi.stubEnv('OPENH3_IMG_PLATFORM', 'openai');
    vi.stubEnv('OPENH3_IMG_MODEL', 'byok-image');
    vi.stubEnv('OPENH3_IMG_API_KEY', 'synthetic-key');
    const byok = vi
      .spyOn(imageGenCore, 'executeImageGeneration')
      .mockResolvedValue({ success: true, text: 'unexpected fallback' });
    f.service().setAccountDefault('image', f.ref);
    const original = f.service().accountBroker.catalog.bind(f.service().accountBroker);
    vi.spyOn(f.service().accountBroker, 'catalog').mockImplementationOnce(async (target) => {
      const catalog = await original(target);
      f.service().setAccountDefault('image', null);
      return catalog;
    });
    const result = await invoke('openh3_image_generation', { prompt: 'selected account image' });
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_SELECTION_CHANGED') }],
    });
    expect(byok).not.toHaveBeenCalled();
    expect(f.upstream).toHaveLength(0);
  });
  it('stops the selected account image callback if the default clears before the context request resolves', async () => {
    const f = await fixture();
    await import('@/process/resources/builtinMcp/imageGenServer');
    vi.stubEnv('OPENH3_IMG_PLATFORM', 'openai');
    vi.stubEnv('OPENH3_IMG_MODEL', 'byok-image');
    vi.stubEnv('OPENH3_IMG_API_KEY', 'synthetic-key');
    const byok = vi
      .spyOn(imageGenCore, 'executeImageGeneration')
      .mockResolvedValue({ success: true, text: 'unexpected fallback' });
    f.service().setAccountDefault('image', f.ref);
    const original = f.service().accountSelection.bind(f.service());
    vi.spyOn(f.service(), 'accountSelection').mockImplementationOnce((kind, scope) => {
      f.service().setAccountDefault('image', null);
      return original(kind, scope);
    });
    const reply = await invoke('openh3_image_generation', { prompt: 'keep account route' });
    expect(reply).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_SELECTION_CHANGED') }],
    });
    expect(byok).not.toHaveBeenCalled();
    expect(f.upstream).toHaveLength(0);
    expect(await accountImage('initially unselected')).toBeUndefined();
  });
  it.each([false, true])(
    'recovers the durable original video before catalog or attachment processing (cleared default: %s)',
    async (cleared) => {
      const f = await fixture();
      f.service().setAccountDefault('video', f.vid);
      const submissionId = randomUUID();
      const original = await accountVideo({ prompt: 'original', duration: 8, width: 1280, height: 720 }, submissionId);
      f.reload();
      if (cleared) f.service().setAccountDefault('video', null);
      const catalog = vi.spyOn(f.service().accountBroker, 'catalog').mockRejectedValue(new Error('catalog offline'));
      const replay = await accountVideo(
        { prompt: 'changed retry', duration: 4, imagePaths: ['missing.png'] },
        submissionId
      );
      expect(replay).toMatchObject({
        id: original.id,
        model: f.vid.modelId,
        mediaParameters: { size: '1280x720', seconds: 8 },
      });
      expect(catalog).not.toHaveBeenCalled();
      expect(f.upstream).toHaveLength(1);
      expect(JSON.stringify(replay)).not.toMatch(/original|changed retry|private-remote-receipt|grant-subject/);
      vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'revoked');
      await expect(accountVideo({ prompt: 'recover' }, submissionId)).rejects.toThrow('CLOUD_MEDIA_RUNTIME_REQUIRED');
      vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'valid');
      f.relogin();
      await expect(accountVideo({ prompt: 'recover' }, submissionId)).rejects.toThrow('CLOUD_MEDIA_ACCOUNT_CHANGED');
      expect(f.upstream).toHaveLength(1);
    }
  );
  it('recovers a video from the tool callback after clearing its ordinary default', async () => {
    const f = await fixture();
    await import('@/process/resources/builtinMcp/videoMediaServer');
    f.service().setAccountDefault('video', f.vid);
    const submissionId = randomUUID();
    const original = await accountVideo({ prompt: 'accepted' }, submissionId);
    f.service().setAccountDefault('video', null);
    const catalog = vi.spyOn(f.service().accountBroker, 'catalog').mockRejectedValue(new Error('catalog offline'));
    const reply = await invoke('openh3_cloud_video_generate', { input: { prompt: 'recover' }, submissionId });
    expect(reply.isError).not.toBe(true);
    expect(JSON.parse(reply.content[0].text).job.id).toBe(original.id);
    expect(catalog).not.toHaveBeenCalled();
    expect(f.upstream).toHaveLength(1);
  });
  it.each([
    { mode: 'text_to_video' as const, imagePaths: [], referenceRoles: [] },
    { mode: 'first_frame_to_video' as const, imagePaths: ['first.png'], referenceRoles: ['first_frame' as const] },
    { mode: undefined, imagePaths: ['first.png'], referenceRoles: ['first_frame' as const] },
  ])('translates representable v1 video roles and mode ($mode)', async (input) => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    fs.writeFileSync(path.join(f.workspace, 'first.png'), f.firstFrame);
    const result = await accountVideo({ prompt: 'legacy compatible', ...input }, randomUUID());
    expect(result.status).toBe('queued');
    expect(f.upstream).toEqual([
      {
        prompt: 'legacy compatible',
        model: f.vid.modelId,
        binding: 'grant-subject',
        ...(input.imagePaths.length
          ? { reference: { mime_type: 'image/png', data: f.firstFrame.toString('base64') } }
          : {}),
      },
    ]);
  });
  it('rejects v1 roles or modes that would discard or reinterpret attachments', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    for (const input of [
      { mode: 'text_to_video' as const, imagePaths: ['first.png'] },
      { mode: 'first_frame_to_video' as const, imagePaths: [] },
      { imagePaths: ['first.png'], referenceRoles: ['last_frame' as const] },
      { imagePaths: ['first.png'], referenceRoles: ['reference' as const] },
      { imagePaths: ['first.png', 'last.png'], referenceRoles: ['first_frame' as const, 'last_frame' as const] },
    ])
      await expect(accountVideo({ prompt: 'keep roles', ...input }, randomUUID())).rejects.toThrow(
        'CLOUD_MEDIA_VIDEO_INPUT_UNSUPPORTED'
      );
    expect(f.upstream).toHaveLength(0);
  });
  it('advertises account inputs when an ordinary account default exists at registration', async () => {
    const f = await fixture();
    f.service().setAccountDefault('video', f.vid);
    vi.resetModules();
    registered.clear();
    await import('@/process/resources/builtinMcp/videoMediaServer');
    const schema = z.object(toolSchemas.get('openh3_cloud_video_generate')!);
    expect(
      schema.safeParse({
        submissionId: randomUUID(),
        input: { prompt: 'ordinary account', mode: 'text_to_video', duration: 3600 },
      }).success
    ).toBe(true);
  });
  it('accepts account mode after an ordinary default is selected without restarting the registered tool', async () => {
    const f = await fixture();
    vi.resetModules();
    registered.clear();
    await import('@/process/resources/builtinMcp/videoMediaServer');
    const schema = z.object(toolSchemas.get('openh3_cloud_video_generate')!);
    f.service().setAccountDefault('video', f.vid);
    const input = schema.parse({
      submissionId: randomUUID(),
      input: { prompt: 'newly selected', mode: 'text_to_video' },
    });
    const reply = await invoke('openh3_cloud_video_generate', input);
    expect(reply.isError).not.toBe(true);
    expect(f.upstream).toEqual([{ prompt: 'newly selected', model: f.vid.modelId, binding: 'grant-subject' }]);
  });
  it.each(['5000x3000', '1280x4097', '0x720', 'named-size'])(
    'rejects invalid legacy size %s before reserving its submission identity',
    async (size) => {
      const f = await fixture();
      f.service().setAccountDefault('video', f.vid);
      const submissionId = randomUUID();
      const input = { conversationId: f.conversationId, submissionId, input: { prompt: 'size check', size } };
      const rejected = await f.rawApi('video', JSON.stringify(input));
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: 'CLOUD_MEDIA_CAPABILITY_UNSUPPORTED' });
      await import('@/process/resources/builtinMcp/videoMediaServer');
      const invalid = await invoke('openh3_cloud_video_generate', { submissionId, input: input.input });
      expect(invalid.content[0].text).toContain('CLOUD_MEDIA_SIZE_UNSUPPORTED');
      expect(invalid.content[0].text).toContain('same submissionId');
      expect(invalid.content[0].text).not.toMatch(/still attached|compatible model/i);
      expect(f.persisted()).not.toContain(submissionId);
      expect(f.upstream).toHaveLength(0);
      const corrected = await f.rawApi(
        'video',
        JSON.stringify({ ...input, input: { ...input.input, size: '1280x720' } })
      );
      expect(corrected.status).toBe(202);
      expect(await corrected.json()).toMatchObject({ status: 'queued', width: 1280, height: 720 });
      expect(f.upstream).toEqual([
        { prompt: 'size check', size: '1280x720', model: f.vid.modelId, binding: 'grant-subject' },
      ]);
    }
  );
  it.each([
    ['image', 24],
    ['video', 32],
  ] as const)('enforces the exact desktop %s JSON body ceiling', async (kind, mebibytes) => {
    const f = await fixture();
    await f.api('account-default', { kind, ...(kind === 'image' ? f.ref : f.vid) }, 'ui');
    const payload = JSON.stringify({
      conversationId: f.conversationId,
      input: { prompt: 'within limit' },
      ...(kind === 'video' ? { submissionId: randomUUID() } : {}),
    });
    const limit = mebibytes * 1024 * 1024;
    const exact = await f.rawApi(kind, ' '.repeat(limit - Buffer.byteLength(payload)) + payload);
    expect(exact.status).toBe(kind === 'image' ? 200 : 202);
    await exact.body?.cancel();
    const over = await f.rawApi(kind, ' '.repeat(limit + 1 - Buffer.byteLength(payload)) + payload);
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ error: 'CLOUD_MEDIA_INPUT_TOO_LARGE' });
    expect(f.upstream).toHaveLength(1);
  });
  it('uses v2 references without dropping inputs and reports nearest duration', async () => {
    const sharp = (await import('sharp')).default;
    const f = await fixture([
      {
        model_id: 'vid-fixture',
        display_name: 'Video',
        kind: 'video',
        modes: ['text_to_video', 'first_last_frame_to_video'],
        image_input: {
          max_count: 2,
          max_bytes: 4194304,
          max_total_bytes: 8388608,
          mime_types: ['image/jpeg', 'image/png', 'image/webp'],
          roles: ['first_frame', 'last_frame'],
        },
        sizes: ['1280x720'],
        ratios: ['16:9'],
        duration: { default_seconds: 5, min_seconds: 4, max_seconds: 8, options_seconds: [4, 5, 8] },
      },
    ]);
    await f.api('account-default', { kind: 'video', ...f.vid }, 'ui');
    const files = ['first.png', 'last.png'].map((name) => path.join(f.workspace, name));
    for (const [i, file] of files.entries())
      fs.writeFileSync(
        file,
        await sharp({ create: { width: 3200, height: 1600, channels: 3, background: i ? 'blue' : 'red' } })
          .png()
          .toBuffer()
      );
    const job = await accountVideo({ prompt: 'move', duration: 10, imagePaths: files }, randomUUID());
    expect(job).toMatchObject({ status: 'queued' });
    expect(f.upstream).toHaveLength(1);
    const sent = f.upstream[0] as {
      mode: string;
      seconds: number;
      references: Array<{ role: string; mime_type: string; data: string }>;
    };
    expect(sent.mode).toBe('first_last_frame_to_video');
    expect(sent.seconds).toBe(8);
    expect(sent.references.map((ref) => ref.role)).toEqual(['first_frame', 'last_frame']);
    for (const ref of sent.references)
      expect((await sharp(Buffer.from(ref.data, 'base64')).metadata()).width).toBe(2560);
  });
  it('rejects attached images for a text-only v2 model and suggests compatible models without submitting', async () => {
    const f = await fixture([
      { model_id: 'img-fixture', display_name: 'Text only', kind: 'image', modes: ['text_to_image'] },
      {
        model_id: 'editor',
        display_name: 'Editor',
        kind: 'image',
        modes: ['image_edit'],
        image_input: {
          max_count: 4,
          max_bytes: 4194304,
          max_total_bytes: 16777216,
          mime_types: ['image/jpeg'],
          roles: ['reference'],
        },
      },
    ]);
    await f.api('account-default', { kind: 'image', ...f.ref }, 'ui');
    await expect(accountImage('edit', ['keep.png'])).rejects.toMatchObject({
      message: 'CLOUD_MEDIA_CAPABILITY_UNSUPPORTED',
      diagnosis: expect.objectContaining({
        compatibleModels: [{ model_id: 'editor', display_name: 'Editor', maxReferenceCount: 4 }],
        automaticModelSwitchAllowed: false,
      }),
    });
    expect(f.upstream).toHaveLength(0);
  });
  it('keeps diagnostic facts while directing the Agent to give plain next steps', async () => {
    const message = JSON.parse(
      accountMediaFailure(
        Object.assign(new Error('CLOUD_MEDIA_CAPABILITY_UNSUPPORTED'), {
          diagnosis: {
            compatibleModels: [{ model_id: 'editor', display_name: 'Editor', maxReferenceCount: 2 }],
            preserveAttachedImages: true,
          },
        })
      )
    ) as { diagnosis: unknown; userExplanation: string };
    expect(message.diagnosis).toMatchObject({ compatibleModels: [{ model_id: 'editor', maxReferenceCount: 2 }] });
    expect(message.userExplanation).toContain('plain language');
    expect(message.userExplanation).toContain('images are still attached');
    expect(message.userExplanation).toContain('Do not mention byte sizes or MIME');
    expect(message.userExplanation).toContain('internal submission');
    const tooLarge = JSON.parse(accountMediaFailure(new Error('CLOUD_MEDIA_REFERENCE_TOO_LARGE'))) as {
      userExplanation: string;
    };
    expect(tooLarge.userExplanation).toContain('after automatic compression');
    expect(ACCOUNT_MEDIA_AGENT_RULES).toContain('plain language');
  });
  it('honors explicit reference roles on a model supporting multi-reference video only', async () => {
    const sharp = (await import('sharp')).default;
    const f = await fixture([
      {
        model_id: 'vid-fixture',
        display_name: 'Reference video',
        kind: 'video',
        modes: ['multi_reference_video'],
        image_input: {
          max_count: 9,
          max_bytes: 4194304,
          max_total_bytes: 25165824,
          mime_types: ['image/jpeg'],
          roles: ['reference'],
        },
      },
    ]);
    await f.api('account-default', { kind: 'video', ...f.vid }, 'ui');
    const file = path.join(f.workspace, 'subject.png');
    fs.writeFileSync(
      file,
      await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } })
        .png()
        .toBuffer()
    );
    await accountVideo(
      { prompt: 'combine', imagePaths: [file, file], referenceRoles: ['reference', 'reference'] },
      randomUUID()
    );
    expect(f.upstream[0]).toMatchObject({
      mode: 'multi_reference_video',
      references: [{ role: 'reference' }, { role: 'reference' }],
    });
  });
  it('never submits to an ordinary default changed after the capability context was read', async () => {
    const f = await fixture([
      { model_id: 'vid-fixture', display_name: 'Video', kind: 'video', modes: ['text_to_video'] },
      { model_id: 'other-video', display_name: 'Other', kind: 'video', modes: ['text_to_video'] },
    ]);
    await f.api('account-default', { kind: 'video', ...f.vid }, 'ui');
    const original = f.service().accountBroker.catalog.bind(f.service().accountBroker);
    const read = vi.spyOn(f.service().accountBroker, 'catalog').mockImplementationOnce(async (target) => {
      const value = await original(target);
      f.service().setAccountDefault('video', { ...f.vid, modelId: 'other-video' });
      return value;
    });
    await expect(accountVideo({ prompt: 'same model please' }, randomUUID())).rejects.toThrow(
      'CLOUD_MEDIA_SELECTION_CHANGED'
    );
    expect(f.upstream).toHaveLength(0);
    read.mockRestore();
  });
  it('edits with all ordered references and accepts the existing attachment marker', async () => {
    const sharp = (await import('sharp')).default;
    const f = await fixture([
      {
        model_id: 'img-fixture',
        display_name: 'Editor',
        kind: 'image',
        modes: ['text_to_image', 'image_edit'],
        image_input: {
          max_count: 4,
          max_bytes: 4194304,
          max_total_bytes: 16777216,
          mime_types: ['image/jpeg', 'image/png', 'image/webp'],
          roles: ['reference'],
        },
        sizes: ['1024x1024'],
        ratios: ['1:1'],
        features: { seed: true },
      },
    ]);
    await f.api('account-default', { kind: 'image', ...f.ref }, 'ui');
    for (const [i, name] of ['a.png', 'b.png'].entries())
      fs.writeFileSync(
        path.join(f.workspace, name),
        await sharp({ create: { width: 3000, height: 2000, channels: 3, background: i ? 'red' : 'blue' } })
          .png()
          .toBuffer()
      );
    const reply = await accountImage('combine', ['@a.png', 'b.png'], 1920, 1080, undefined, {
      ratio: '1:1',
      seed: 123,
    });
    expect(reply?.content.some((item) => item.text.includes('adjustments'))).toBe(true);
    expect(reply?.structuredContent).toEqual({
      generatedImage: { schemaVersion: 1, path: expect.stringContaining(f.workspace) },
    });
    const savedImages = generatedImagePaths([
      {
        type: 'tool_call',
        content: {
          name: 'mcpToolCall',
          args: { tool: 'openh3_image_generation' },
          status: 'completed',
          output: reply!.content.map((item) => item.text).join('\n'),
        },
      },
    ]);
    expect(savedImages).toHaveLength(1);
    expect(fs.readFileSync(savedImages[0])).toEqual(f.firstFrame);
    const sent = f.upstream[0] as { references: Array<{ mime_type: string; data: string; role: string }> };
    expect(sent).toMatchObject({ mode: 'image_edit', size: '1024x1024', ratio: '1:1', options: { seed: 123 } });
    expect(sent.references).toHaveLength(2);
    for (const ref of sent.references) {
      expect(ref).toMatchObject({ mime_type: 'image/jpeg', role: 'reference' });
      expect((await sharp(Buffer.from(ref.data, 'base64')).metadata()).width).toBe(2048);
    }
  });
  it('marks a refreshed-catalog rejection as definitive without claiming an uncertain submit', async () => {
    const models = [
      {
        model_id: 'vid-fixture',
        display_name: 'Video',
        kind: 'video',
        modes: ['text_to_video'],
        duration: { default_seconds: 5, min_seconds: 4, max_seconds: 8 },
        features: { audio: true },
      },
    ];
    const f = await fixture(models);
    await f.api('account-default', { kind: 'video', ...f.vid }, 'ui');
    const original = f.service().accountBroker.catalog.bind(f.service().accountBroker);
    vi.spyOn(f.service().accountBroker, 'catalog').mockImplementationOnce(async (target) => {
      const value = await original(target);
      models[0].duration.max_seconds = 5;
      return value;
    });
    await import('@/process/resources/builtinMcp/videoMediaServer');
    const submissionId = randomUUID();
    await expect(accountVideo({ prompt: 'eight', duration: 8 }, submissionId)).rejects.toMatchObject({
      details: { state: 'not_sent', reason: 'CLOUD_MEDIA_CATALOG_CHANGED' },
    });
    const { job } = JSON.parse(f.persisted()).jobs[0];
    expect(JSON.parse((await invoke('openh3_cloud_video_recover', { submissionId })).content[0].text)).toMatchObject({
      state: 'not_sent',
      reason: 'CLOUD_MEDIA_CATALOG_CHANGED',
    });
    expect(job).toMatchObject({ status: 'failed', submissionUncertain: false, error: 'CLOUD_MEDIA_CATALOG_CHANGED' });
    expect(f.upstream).toHaveLength(0);
  });
  it.each(['wrong-key', 'wrong-socket', 'socket-closed'] as const)(
    'withholds the privileged request after an invalid handshake (%s)',
    async (fault) => {
      const identity = generateKeyPairSync('ed25519');
      const responder = fault === 'wrong-key' ? generateKeyPairSync('ed25519') : identity;
      const requests: Array<{ path: string; token?: string }> = [];
      const endpoint = http.createServer((req, res) => {
        const url = new URL(req.url!, 'http://localhost');
        requests.push({ path: url.pathname, token: req.headers['x-openh3-runtime-token'] as string | undefined });
        const nonce = url.searchParams.get('nonce') ?? '';
        res.writeHead(200, {
          'content-type': 'application/json',
          ...(fault === 'socket-closed' ? { connection: 'close' } : {}),
        });
        const challenge = desktopChallenge(
          nonce,
          req.socket.localPort,
          fault === 'wrong-socket' ? 1 : req.socket.remotePort
        );
        res.end(JSON.stringify({ signature: sign(null, challenge, responder.privateKey).toString('base64') }));
      });
      await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
      try {
        const context = {
          port: (endpoint.address() as { port: number }).port,
          publicKey: identity.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        };
        await expect(
          accountMediaFetch(
            '/api/cloud-video/account-video',
            { 'x-openh3-runtime-token': 'valid' },
            '{}',
            AbortSignal.timeout(3000),
            context
          )
        ).rejects.toThrow('CLOUD_MEDIA_ENDPOINT_UNVERIFIED');
        expect(requests).toEqual([{ path: '/api/cloud-video/account-challenge', token: undefined }]);
      } finally {
        endpoint.closeAllConnections();
        await new Promise<void>((resolve) => endpoint.close(() => resolve()));
      }
    }
  );
  it('delivers an ordinary-chat image and uses its bytes as the first frame of a durable deduplicated video', async () => {
    const f = await fixture();
    await import('@/process/resources/builtinMcp/imageGenServer');
    await import('@/process/resources/builtinMcp/videoMediaServer');
    expect(await accountImage('poster')).toBeUndefined();
    expect((await f.api('account-default')).status).toBe(403);
    for (const [kind, target] of [
      ['image', f.ref],
      ['video', f.vid],
    ] as const) {
      expect((await f.api('account-default', { kind, ...target })).status).toBe(403);
      expect((await f.api('account-default', { kind, ...target }, 'ui')).status).toBe(200);
    }
    const result = await invoke('openh3_image_generation', { prompt: 'poster', width: 512, height: 512 });
    expect(result.isError).not.toBe(true);
    const filename = result.content[0].text.slice('Generated image saved to: '.length);
    expect(
      generatedImagePaths([
        {
          type: 'tool_call',
          content: { name: 'openh3_image_generation', status: 'completed', output: JSON.stringify(result) },
        },
      ])
    ).toEqual([filename]);
    expect(JSON.parse(result.content[1].text)).toEqual({ generatedImage: { schemaVersion: 1, path: filename } });
    expect(path.dirname(filename)).toBe(f.workspace);
    expect(fs.readFileSync(filename)).toEqual(f.firstFrame);
    const id = randomUUID();
    const input = { prompt: 'animate it', duration: 4, imagePaths: [filename] };
    const generation = await invoke('openh3_cloud_video_generate', { input, submissionId: id });
    expect(generation.isError).not.toBe(true);
    const job = JSON.parse(generation.content[0].text).job;
    expect(job).toMatchObject({ model: f.vid.modelId, status: 'queued' });
    expect(job).not.toHaveProperty('remoteId');
    f.reload();
    expect((await accountVideo(input, id)).id).toBe(job.id);
    expect(f.upstream).toEqual([
      { binding: 'grant-subject', model: f.ref.modelId, prompt: 'poster', size: '512x512' },
      {
        binding: 'grant-subject',
        model: f.vid.modelId,
        prompt: 'animate it',
        seconds: 4,
        reference: { mime_type: 'image/png', data: f.firstFrame.toString('base64') },
      },
    ]);
    expect(f.persisted()).not.toMatch(/media-only|animate it|valid|reference|playbackToken/);
    await f.service().poll();
    const jpath = 'jobs/' + job.id;
    const scope = '?conversationId=' + f.conversationId;
    expect((await f.api(jpath + scope)).status).toBe(403);
    const reading = await invoke('openh3_cloud_video_status', { jobId: job.id, waitMs: 0 });
    expect(JSON.parse(reading.content[0].text).job).toMatchObject({ status: 'succeeded' });
    expect(reading.content[0].text).not.toContain('playbackToken');
    const status = await (await f.api(jpath + scope, undefined, 'ui')).json();
    expect(status).toMatchObject({ status: 'succeeded', playbackToken: expect.any(String) });
    expect((await f.api(jpath + '/content' + scope)).status).toBe(403);
    const content = jpath + '/content' + scope + '&playbackToken=' + status.playbackToken;
    expect(Buffer.from(await (await f.api(content)).arrayBuffer())).toEqual(f.mp4);
    f.switchAccount();
    expect((await f.api(content)).status).toBe(400);
    expect((await f.api(jpath + scope, undefined, 'ui')).status).toBe(400);
    await expect(accountImage('changed')).rejects.toThrow('CLOUD_MEDIA_ACCOUNT_CHANGED');
    expect(f.upstream).toHaveLength(2);
  });
  it('limits a newly registered media server to account work, including legacy tool aliases', async () => {
    const f = await fixture();
    vi.stubEnv('OPENH3_MEDIA_ACCOUNT_ONLY', '1');
    vi.resetModules();
    registered.clear();
    await import('@/process/resources/builtinMcp/imageGenServer');
    await import('@/process/resources/builtinMcp/videoMediaServer');
    expect([...registered.keys()].sort()).toEqual([
      'aionui_account_image_capabilities',
      'aionui_account_video_capabilities',
      'aionui_cloud_video_generate',
      'aionui_cloud_video_recover',
      'aionui_cloud_video_status',
      'aionui_image_generation',
      'openh3_account_image_capabilities',
      'openh3_account_video_capabilities',
      'openh3_cloud_video_generate',
      'openh3_cloud_video_recover',
      'openh3_cloud_video_status',
      'openh3_image_generation',
    ]);
    const none = await invoke('aionui_image_generation', { prompt: 'before selection' });
    expect(none).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_NOT_SELECTED') }],
    });
    await f.api('account-default', { kind: 'image', ...f.ref }, 'ui');
    expect((await invoke('aionui_image_generation', { prompt: 'first' })).isError).not.toBe(true);
    expect(
      (await invoke('aionui_cloud_video_generate', { input: { prompt: 'video' }, submissionId: randomUUID() })).isError
    ).toBe(true);
    expect(f.upstream).toHaveLength(1);
  });
  it('pins explicit creation; rejects missing binding, subject, token, edit inputs and omitted scope', async () => {
    const f = await fixture(),
      requestId = randomUUID();
    f.setCreation({ requestId, kind: 'image', source: 'cloud', id: accountMediaId(f.ref.accountId, f.ref.modelId) });
    await import('@/process/resources/builtinMcp/imageGenServer');
    vi.stubEnv('OPENH3_CREATION_KIND', 'image');
    vi.stubEnv('OPENH3_CREATION_SOURCE', 'cloud');
    vi.stubEnv('OPENH3_CREATION_MODEL', accountMediaId(f.ref.accountId, f.ref.modelId));
    expect(await invoke('openh3_image_generation', { prompt: 'poster' })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('CLOUD_MEDIA_BINDING_REQUIRED') }],
    });
    vi.stubEnv('OPENH3_CREATION_REQUEST_ID', requestId);
    await expect(accountImage('poster')).rejects.toThrow('CLOUD_MEDIA_NOT_SELECTED');
    expect(
      (await f.api('account-bind', { kind: 'image', requestId, conversationId: f.conversationId, ...f.ref }, 'ui'))
        .status
    ).toBe(200);
    await expect(accountImage('change', ['ref.png'])).rejects.toThrow('CLOUD_MEDIA_IMAGE_INPUT_UNSUPPORTED');
    vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'revoked');
    await expect(accountImage('poster')).rejects.toThrow('CLOUD_MEDIA_RUNTIME_REQUIRED');
    vi.stubEnv('OPENH3_RUNTIME_TOKEN', 'valid');
    vi.stubEnv('OPENH3_USER_ID', 'other');
    await expect(accountImage('poster')).rejects.toThrow('CLOUD_MEDIA_RUNTIME_REQUIRED');
    vi.stubEnv('OPENH3_USER_ID', 'system_default_user');
    expect((await invoke('openh3_image_generation', { prompt: 'poster' })).isError).not.toBe(true);
    vi.stubEnv('OPENH3_CREATION_REQUEST_ID', '');
    await f.api('account-default', { kind: 'image', ...f.ref }, 'ui');
    await expect(accountImage('ignore bound selection')).rejects.toThrow('CLOUD_VIDEO_SCOPE_MISMATCH');
    await f.api('account-default', { kind: 'image', modelId: null }, 'ui');
    expect(await accountImage('poster')).toBeUndefined();
    expect(f.upstream).toHaveLength(1);
  });
  it.each([false, true])(
    'reads an existing connection submission only in its live creation request (managed %s)',
    async (managed) => {
      const f = await fixture();
      const requestId = randomUUID();
      const submissionId = randomUUID();
      const connection = f.service().saveConnection({
        name: 'manual',
        protocol: 'vllm-h3',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'private',
      });
      f.service().bind(requestId, f.conversationId, connection.id, managed);
      const creation = {
        requestId,
        kind: 'video',
        source: managed ? 'local' : 'cloud',
        id: managed ? 'managed-h3' : 'cloud-video:' + connection.id,
      };
      f.setCreation(creation);
      vi.stubEnv('OPENH3_CREATION_KIND', creation.kind);
      vi.stubEnv('OPENH3_CREATION_SOURCE', creation.source);
      vi.stubEnv('OPENH3_CREATION_MODEL', creation.id);
      vi.stubEnv('OPENH3_CREATION_REQUEST_ID', requestId);
      await import('@/process/resources/builtinMcp/videoMediaServer');
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ id: 'remote', status: 'queued' }));
      const accepted = await f
        .service()
        .submit(
          requestId,
          { prompt: 'original' },
          submissionId,
          managed ? { protocol: connection.protocol, baseUrl: connection.baseUrl } : undefined
        );
      expect(accepted.status).toBe('queued');
      expect(fetch).toHaveBeenCalledOnce();
      fetch.mockRestore();
      await f.service().setAccountDefault('video', f.vid);
      const recover = () => invoke('openh3_cloud_video_recover', { submissionId });
      const result = await recover();
      expect(JSON.parse(result.content[0].text).cloudVideoJobId).toBe(accepted.id);
      expect(result.content[0].text).not.toContain('private');
      const file = path.join(
        path.dirname(JSON.parse(process.env.OPENH3_DESKTOP_MEDIA_CONTEXT!).defaultsFile),
        'cloud-video.json'
      );
      const legacy = JSON.parse(f.persisted());
      const lower = 'adba6070-cfa6-4555-b20a-a90ccee935cb';
      const duplicate = structuredClone(legacy.jobs[0]);
      duplicate.job.id = randomUUID();
      duplicate.job.submissionId = lower.toUpperCase();
      legacy.jobs[0].job.submissionId = lower;
      legacy.jobs.push(duplicate);
      fs.writeFileSync(file, JSON.stringify(legacy));
      f.reload();
      const byCase = (id: string) => invoke('openh3_cloud_video_recover', { submissionId: id });
      expect(JSON.parse((await byCase(lower.toUpperCase())).content[0].text).job.id).toBe(duplicate.job.id);
      expect((await byCase('A' + lower.slice(1))).content[0].text).toContain('CLOUD_VIDEO_SUBMISSION_AMBIGUOUS');
      legacy.jobs[0].job.submissionId = submissionId;
      fs.writeFileSync(file, JSON.stringify(legacy));
      f.reload();
      f.setCreation({ ...creation, requestId: randomUUID() });
      expect((await recover()).content[0].text).toContain('CLOUD_VIDEO_SCOPE_MISMATCH');
      f.setCreation({ ...creation, id: 'cloud-video:' + randomUUID() });
      expect((await recover()).content[0].text).toContain('CLOUD_VIDEO_SCOPE_MISMATCH');
      expect(f.upstream).toEqual([]);
    }
  );

  it('submits and monitors a bound account video from the ordinary video tool callback', async () => {
    const f = await fixture();
    const requestId = randomUUID();
    const model = accountMediaId(f.vid.accountId, f.vid.modelId);
    f.setCreation({ requestId, kind: 'video', source: 'cloud', id: model });
    vi.stubEnv('OPENH3_CREATION_KIND', 'video');
    vi.stubEnv('OPENH3_CREATION_SOURCE', 'cloud');
    vi.stubEnv('OPENH3_CREATION_MODEL', model);
    vi.stubEnv('OPENH3_CREATION_REQUEST_ID', requestId);
    await import('@/process/resources/builtinMcp/videoMediaServer');
    await f.api('account-bind', { kind: 'video', requestId, conversationId: f.conversationId, ...f.vid }, 'ui');
    const schema = z.object(toolSchemas.get('openh3_cloud_video_generate')!);
    const submissionId = randomUUID();
    for (const extra of [
      { seed: 0 },
      { aspectRatio: '16:9' },
      { duration: 4.4 },
      { imagePaths: ['first.png', 'last.png'] },
    ]) {
      expect(schema.safeParse({ input: { prompt: 'timelapse', ...extra }, submissionId }).success).toBe(true);
      expect(
        (await invoke('openh3_cloud_video_generate', { input: { prompt: 'timelapse', ...extra }, submissionId }))
          .isError
      ).toBe(true);
    }
    expect(f.upstream).toHaveLength(0);
    const reply = await invoke('aionui_cloud_video_generate', {
      input: { prompt: 'timelapse', duration: 8, width: 1024, height: 768 },
      submissionId,
    });
    expect(reply.isError).not.toBe(true);
    const { cloudVideoJobId } = JSON.parse(reply.content[0].text);
    const recover = () => invoke('openh3_cloud_video_recover', { submissionId });
    expect(JSON.parse((await recover()).content[0].text).cloudVideoJobId).toBe(cloudVideoJobId);
    vi.stubEnv('OPENH3_CREATION_REQUEST_ID', randomUUID());
    expect((await recover()).isError).toBe(true);
    expect((await recover()).content[0].text).not.toContain(cloudVideoJobId);
    vi.stubEnv('OPENH3_CREATION_REQUEST_ID', requestId);
    f.setCreation({ requestId: randomUUID(), kind: 'video', source: 'cloud', id: model });
    expect((await recover()).content[0].text).toContain('CLOUD_VIDEO_SCOPE_MISMATCH');
    f.setCreation({ requestId, kind: 'video', source: 'cloud', id: model });
    expect(f.upstream).toEqual([
      { model: f.vid.modelId, prompt: 'timelapse', binding: 'grant-subject', size: '1024x768', seconds: 8 },
    ]);
    await f.service().poll();
    const status = await invoke('aionui_cloud_video_status', { jobId: cloudVideoJobId, waitMs: 0 });
    expect(JSON.parse(status.content[0].text).job).toMatchObject({
      requestId,
      conversationId: f.conversationId,
      status: 'succeeded',
    });
  });
  it('stops polling an old video grant after logging back into the same account before the next tick', async () => {
    const f = await fixture();
    await f.api('account-default', { kind: 'video', ...f.vid }, 'ui');
    const job = await accountVideo({ prompt: 'first session' }, randomUUID());
    f.relogin();
    await f.service().poll();
    expect(f.service().job(job.id, f.conversationId)).toMatchObject({
      status: 'failed',
      stage: 'failed',
      error: 'CLOUD_CONFLICT',
    });
    expect(f.statusReads()).toBe(1);
    f.reload();
    await f.service().poll();
    expect(f.statusReads()).toBe(1);
    expect(f.upstream).toHaveLength(1);
  });
});
