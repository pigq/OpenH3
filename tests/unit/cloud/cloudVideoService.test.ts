import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudVideoService } from '@/process/services/media/cloud/CloudVideoService';
import { AccountMediaBroker } from '@/process/services/media/cloud/accountMediaBroker';
import type { RemoteVideoJob } from '@/common/chat/document/creation/cloudVideo';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-video-'));
  roots.push(root);
  const adapter = {
    submit: vi.fn(async (): Promise<RemoteVideoJob> => ({ id: 'remote-1', status: 'queued', progress: 0 })),
    retrieve: vi.fn(async (): Promise<RemoteVideoJob> => ({ id: 'remote-1', status: 'completed', progress: 100 })),
    download: vi.fn(async () => new Response(Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]))),
  };
  const options = { root, adapter: () => adapter };
  const service = new CloudVideoService(options);
  const connection = service.saveConnection({
    name: 'H3',
    protocol: 'vllm-h3',
    baseUrl: 'http://server/v1',
    model: '',
    apiKey: 'secret',
  });
  service.bind('request', 'conversation', connection.id);
  return { root, adapter, service, connection, options };
}
describe('persistent cloud video jobs', () => {
  it.runIf(process.platform === 'win32')(
    'recovers from a transient file lock while saving a submitted job',
    async () => {
      const { service, adapter, options } = fixture();
      const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      });
      try {
        const job = await service.submit('request', { prompt: 'fox' });
        expect(new CloudVideoService(options).job(job.id, 'conversation')).toMatchObject({ remoteId: 'remote-1' });
        expect(adapter.submit).toHaveBeenCalledTimes(1);
      } finally {
        rename.mockRestore();
      }
    }
  );
  it('only submits a managed first clip to its explicitly confirmed connection', async () => {
    const { service, adapter, connection, options } = fixture();
    service.bind('managed', 'conversation', connection.id, true);
    await expect(service.submit('managed', { prompt: 'Unconfirmed' }, 'extra')).rejects.toThrow(
      'CLOUD_VIDEO_SCOPE_MISMATCH'
    );
    const expected = { protocol: 'vllm-h3', baseUrl: connection.baseUrl } as const;
    service.saveConnection({ ...connection, baseUrl: 'http://different/v1' });
    const recovered = new CloudVideoService(options);
    await expect(recovered.submit('managed', { prompt: 'Original' }, 'clip', expected)).rejects.toThrow(
      'CREATION_CLOUD_CONNECTION_CHANGED'
    );
    expect(adapter.submit).not.toHaveBeenCalled();
    recovered.saveConnection(connection);
    const job = await recovered.submit('managed', { prompt: 'Original' }, 'clip', expected);
    expect(job).toMatchObject({ conversationId: 'conversation', requestId: 'managed', submissionId: 'clip' });
    expect(adapter.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'Original' }));
  });
  it('preserves submitted state and marks omitted percentages as unknown on every poll', async () => {
    const { service, adapter } = fixture();
    adapter.submit.mockResolvedValueOnce({ id: 'remote-1', status: 'in_progress', progress: 23 });
    const job = await service.submit('request', { prompt: 'fox', aspectRatio: '9:16' });
    expect(job).toMatchObject({ status: 'running', progress: 23, progressKnown: true, aspectRatio: '9:16' });
    adapter.retrieve.mockResolvedValueOnce({ id: 'remote-1', status: 'in_progress' });
    await service.poll();
    expect(service.job(job.id, 'conversation')).toMatchObject({
      status: 'running',
      stage: 'generating',
      progressKnown: false,
      lastCheckedAt: expect.any(String),
    });
  });
  it('exposes downloading while the transfer is pending and finishes only after saving the MP4', async () => {
    const { service, adapter } = fixture();
    const job = await service.submit('request', { prompt: 'fox' });
    let release!: () => void;
    adapter.download.mockReturnValueOnce(
      new Promise((resolve) => {
        const header = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(header);
            release = () => {
              controller.enqueue(Buffer.alloc(12));
              controller.close();
            };
          },
        });
        resolve(new Response(stream, { headers: { 'content-length': '24' } }));
      })
    );
    const polling = service.poll();
    await vi.waitFor(() =>
      expect(service.job(job.id, 'conversation')).toMatchObject({
        stage: 'downloading',
        status: 'running',
        downloadBytes: 12,
        downloadTotalBytes: 24,
      })
    );
    release();
    await polling;
    expect(service.job(job.id, 'conversation')).toMatchObject({
      stage: 'completed',
      status: 'succeeded',
      progress: 100,
    });
  });
  it('stops polling rejected credentials instead of waiting indefinitely', async () => {
    const { service, adapter } = fixture();
    const job = await service.submit('request', { prompt: 'fox' });
    adapter.retrieve.mockRejectedValue(Object.assign(new Error('unauthorized'), { status: 401 }));
    await service.poll();
    expect(service.job(job.id, 'conversation')).toMatchObject({ status: 'failed', error: 'CLOUD_VIDEO_HTTP_401' });
  });
  it.each([
    ['manual', 'authorization'],
    ['managed', 'authorization'],
    ['manual', 'in_progress'],
    ['managed', 'completed'],
    ['manual', 'final verification'],
    ['managed', 'final creation check'],
  ] as const)('keeps a %s receipt stopped after disconnect during %s recovery', async (route, phase) => {
    const { service, adapter, connection, options } = fixture();
    const scope = { requestId: route, conversationId: 'conversation' };
    const runtime = { conversationId: scope.conversationId, userId: 'system_default_user', token: 'valid' };
    const managed = route === 'managed';
    service.bind(route, scope.conversationId, connection.id, managed);
    const expected = managed ? { protocol: connection.protocol, baseUrl: connection.baseUrl } : undefined;
    const { id } = await service.submit(route, { prompt: 'fox' }, 'original', expected);
    adapter.retrieve.mockRejectedValueOnce(new Error('CLOUD_VIDEO_REMOTE_LOST'));
    await service.poll();
    service.close();

    const accountBroker = new AccountMediaBroker(() => undefined);
    const verify = vi.spyOn(accountBroker, 'verify').mockResolvedValue(undefined);
    const authorize = vi.spyOn(accountBroker, 'assertCreation').mockResolvedValue(undefined);
    const resumed = new CloudVideoService({ ...options, accountBroker });
    const controller = new AbortController();
    const finalCheck = phase === 'final verification' || phase === 'final creation check';
    if (phase === 'authorization') authorize.mockImplementationOnce(async () => controller.abort());
    else if (finalCheck) {
      adapter.retrieve.mockResolvedValueOnce({ id: 'remote-1', status: managed ? 'in_progress' : 'queued' });
      const last = phase === 'final verification' ? verify : authorize;
      last.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
        controller.abort();
        await resumed.poll();
      });
    } else
      adapter.retrieve.mockImplementationOnce(async () => {
        controller.abort();
        return { id: 'remote-1', status: phase };
      });
    await resumed.recoverVideo(scope, runtime, 'original', true, () => controller.signal.aborted);
    await resumed.poll();
    expect(resumed.job(id, scope.conversationId)).toMatchObject({
      status: 'failed',
      readIssue: { operation: phase === 'completed' ? 'download' : 'status', reason: 'unavailable' },
    });
    expect(verify).toHaveBeenCalledTimes(finalCheck ? 2 : 1);
    expect(authorize).toHaveBeenCalledTimes(phase === 'final creation check' ? 2 : 1);
    expect(adapter.retrieve).toHaveBeenCalledTimes(phase === 'authorization' ? 1 : 2);
    expect(adapter.download).not.toHaveBeenCalled();

    await expect(resumed.recoverVideo(scope, runtime, 'original', true)).resolves.toMatchObject({
      id,
      status: 'succeeded',
    });
    expect(adapter.retrieve).toHaveBeenCalledTimes(finalCheck || phase === 'in_progress' ? 3 : 2);
    expect(adapter.download).toHaveBeenCalledExactlyOnceWith('remote-1');
    expect(adapter.submit).toHaveBeenCalledOnce();
    expect(resumed.connections()).toEqual([connection]);
  });
  it('reports an invalid completed file as a terminal failure without another download or generation', async () => {
    const { service, adapter } = fixture();
    adapter.download.mockResolvedValueOnce(new Response('not footage'));
    const job = await service.submit('request', { prompt: 'fox' });
    await service.poll();
    await service.poll();
    expect(service.job(job.id, 'conversation')).toMatchObject({
      status: 'failed',
      error: 'CLOUD_VIDEO_INVALID_MP4',
    });
    expect(adapter.download).toHaveBeenCalledOnce();
    expect(adapter.submit).toHaveBeenCalledOnce();
  });
  it('retries failed downloads without submitting another generation', async () => {
    const { service, adapter } = fixture();
    const job = await service.submit('request', { prompt: 'fox' });
    adapter.download.mockRejectedValueOnce(new Error('offline'));
    await service.poll();
    expect(service.job(job.id, 'conversation').status).toBe('running');
    await service.poll();
    expect(service.job(job.id, 'conversation').status).toBe('succeeded');
    expect(adapter.submit).toHaveBeenCalledTimes(1);
  });
  it('keeps the submitted endpoint snapshot after connection settings change', async () => {
    const { service, options, connection, adapter } = fixture();
    await service.submit('request', { prompt: 'fox' });
    service.saveConnection({ ...connection, baseUrl: 'http://other/v1', apiKey: 'new-secret' });
    const factory = vi.fn(() => adapter);
    const resumed = new CloudVideoService({ ...options, adapter: factory });
    await resumed.poll();
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://server/v1', apiKey: 'secret' }));
  });
  it('preserves distinct historical manual jobs and never resolves ambiguous case by insertion order', async () => {
    const { root, service, options, adapter } = fixture();
    const lower = 'adba6070-cfa6-4555-b20a-a90ccee935cb',
      upper = lower.toUpperCase();
    const first = await service.submit('request', { prompt: 'a' }, lower);
    const second = await service.submit('request', { prompt: 'b' }, 'another');
    service.close();
    const file = path.join(root, 'cloud-video.json');
    const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
    legacy.jobs[1].job.submissionId = upper;
    fs.writeFileSync(file, JSON.stringify(legacy));
    const restored = new CloudVideoService(options);
    expect((await restored.submit('request', { prompt: 'b' }, upper)).id).toBe(second.id);
    expect((await restored.submit('request', { prompt: 'a' }, lower)).id).toBe(first.id);
    await expect(restored.submit('request', { prompt: 'ambiguous' }, 'A' + lower.slice(1))).rejects.toThrow(
      'CLOUD_VIDEO_SUBMISSION_AMBIGUOUS'
    );
    expect(adapter.submit).toHaveBeenCalledTimes(2);
  });
  it('supports a later generation in the same conversation with a distinct submission identity', async () => {
    const { service, adapter } = fixture();
    const first = await service.submit('request', { prompt: 'fox' }, 'first');
    await service.poll();
    const second = await service.submit('request', { prompt: 'ocean' }, 'second');
    expect(first.id).not.toBe(second.id);
    expect(adapter.submit).toHaveBeenCalledTimes(2);
  });
  it('submits once and scopes public jobs without credentials', async () => {
    const { service, adapter } = fixture();
    const first = await service.submit('request', { prompt: 'fox' });
    expect(await service.submit('request', { prompt: 'another' })).toEqual(first);
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(service.connections())).not.toContain('secret');
    expect(JSON.stringify(first)).not.toContain('secret');
    expect(() => service.job(first.id, 'other')).toThrow('CLOUD_VIDEO_SCOPE_MISMATCH');
    await service.poll();
    expect(service.job(first.id, 'conversation')).toMatchObject({ status: 'succeeded', remoteId: 'remote-1' });
    expect(fs.existsSync(service.artifact(first.id, 'conversation'))).toBe(true);
  });
  it('persists remote IDs and resumes GET after restart without reposting', async () => {
    const { service, adapter, options } = fixture();
    const job = await service.submit('request', { prompt: 'fox' });
    const recovered = new CloudVideoService(options);
    await recovered.poll();
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    expect(recovered.job(job.id, 'conversation').status).toBe('succeeded');
  });
  it('records ambiguous POST and never submits it again', async () => {
    const { service, adapter } = fixture();
    adapter.submit.mockRejectedValue(new Error('socket closed'));
    const job = await service.submit('request', { prompt: 'fox' });
    expect(job).toMatchObject({ status: 'failed', submissionUncertain: true });
    await service.submit('request', { prompt: 'fox' });
    await service.poll();
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    expect(service.updateIdle()).toBe(true);
  });
  it('keeps a direct connection receipt on a temporary HTTP 404 and retrieves the same video', async () => {
    const { connection } = fixture();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'remote', status: 'queued' }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ id: 'remote', status: 'completed' }))
      .mockResolvedValueOnce(new Response(Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109])));
    const { createVideoAdapter } = await import('@/process/services/media/cloud/videoAdapters');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-direct-'));
    roots.push(root);
    const direct = new CloudVideoService({ root, adapter: (config) => createVideoAdapter(config, fetcher) });
    direct.saveConnection(connection);
    direct.bind('request', 'conversation', connection.id);
    const original = await direct.submit('request', { prompt: 'one video' });
    await direct.poll();
    expect(direct.job(original.id, 'conversation')).toMatchObject({
      status: 'queued',
      readIssue: { operation: 'status', reason: 'retrying' },
    });
    await direct.poll();
    expect(direct.job(original.id, 'conversation')).toMatchObject({ id: original.id, status: 'succeeded' });
    expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'GET', 'GET']);
  });
  it('keeps queued jobs on transient GET failures and reports remote loss', async () => {
    const { service, adapter } = fixture();
    const job = await service.submit('request', { prompt: 'fox' });
    adapter.retrieve.mockRejectedValueOnce(new Error('HTTP_503'));
    await service.poll();
    expect(service.job(job.id, 'conversation').status).toBe('queued');
    adapter.retrieve.mockRejectedValueOnce(Object.assign(new Error('CLOUD_VIDEO_REMOTE_LOST'), { status: 404 }));
    await service.poll();
    expect(service.job(job.id, 'conversation').status).toBe('failed');
  });
});
