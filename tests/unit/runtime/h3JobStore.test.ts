import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createH3Job } from '@/common/chat/document/h3Job';
import { FileH3JobStore } from '@/process/services/runtime/H3JobStore';
import { H3JobRunner } from '@/process/services/runtime/H3JobRunner';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-store-'));
  roots.push(root);
  const filename = path.join(root, 'jobs.json');
  const store = new FileH3JobStore(filename);
  const job = { ...createH3Job({ prompt: 'original' }, 'old'), promptId: 'remote', remoteUncertain: true };
  store.create(job);
  return { root, filename, store, job };
}

function fileError(code: string) {
  return Object.assign(new Error(`filesystem ${code}`), { code });
}

describe('durable H3 job state', () => {
  it.runIf(process.platform === 'win32').each(['EPERM', 'EACCES', 'EBUSY'])(
    'retries a transient Windows %s replacement without deleting committed state',
    (code) => {
      const { root, filename, store, job } = fixture();
      const rename = fs.renameSync.bind(fs);
      let attempts = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        if (attempts++ === 0) {
          expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual([job]);
          throw fileError(code);
        }
        rename(source, destination);
      });
      const updated = store.update(job.id, { status: 'running' });
      expect(attempts).toBe(2);
      expect(store.get(job.id)).toEqual(updated);
      expect(new FileH3JobStore(filename).get(job.id)).toEqual(updated);
      expect(fs.readdirSync(root)).toEqual(['jobs.json']);
    }
  );

  it('keeps memory and disk at the committed job when replacement never succeeds', () => {
    const { root, filename, store, job } = fixture();
    const failure = fileError('EPERM');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw failure;
    });
    expect(() => store.update(job.id, { remoteUncertain: false, status: 'cancelled' })).toThrow(failure);
    expect(rename).toHaveBeenCalledTimes(process.platform === 'win32' ? 6 : 1);
    expect(store.get(job.id)).toEqual(job);
    expect(store.listBlocked()).toEqual([job]);
    expect(new FileH3JobStore(filename).get(job.id)).toEqual(job);
    expect(fs.readdirSync(root)).toEqual(['jobs.json']);
  });

  it('does not publish a newly created job or retry a nontransient replacement error', () => {
    const { root, filename, store, job } = fixture();
    const failure = fileError('ENOSPC');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw failure;
    });
    expect(() => store.create(createH3Job({ prompt: 'new' }, 'new'))).toThrow(failure);
    expect(rename).toHaveBeenCalledOnce();
    expect(store.get('new')).toBeUndefined();
    expect(new FileH3JobStore(filename).get('new')).toBeUndefined();
    expect(store.get(job.id)).toEqual(job);
    expect(fs.readdirSync(root)).toEqual(['jobs.json']);
  });

  it('does not publish an update when writing its temporary file fails', () => {
    const { root, filename, store, job } = fixture();
    const failure = fileError('ENOSPC');
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw failure;
    });
    const rename = vi.spyOn(fs, 'renameSync');
    expect(() => store.update(job.id, { remoteUncertain: false })).toThrow(failure);
    expect(rename).not.toHaveBeenCalled();
    expect(store.get(job.id)).toEqual(job);
    expect(new FileH3JobStore(filename).get(job.id)).toEqual(job);
    expect(fs.readdirSync(root)).toEqual(['jobs.json']);
  });

  it('keeps the remote fence and sends no cancellation when its intent cannot be committed', async () => {
    const { filename, store, job } = fixture();
    const failure = fileError('EPERM');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw failure;
    });
    const client = { generate: vi.fn(), resume: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined) };
    const runner = new H3JobRunner(store, client);
    await expect(runner.cancel(job.id)).rejects.toThrow(failure);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(store.get(job.id)).toEqual(job);
    expect(new FileH3JobStore(filename).get(job.id)).toEqual(job);
    await expect(runner.enqueue({ prompt: 'new' })).rejects.toThrow('H3_REMOTE_STATE_UNCONFIRMED');
    expect(client.generate).not.toHaveBeenCalled();
  });

  it('keeps the committed remote fence if persisting a confirmed cancellation fails', async () => {
    const { filename, store, job } = fixture();
    const failure = fileError('EPERM');
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      const [candidate] = JSON.parse(fs.readFileSync(source, 'utf8'));
      if (!candidate.remoteUncertain) throw failure;
      rename(source, destination);
    });
    const client = { generate: vi.fn(), resume: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined) };
    const runner = new H3JobRunner(store, client);
    await expect(runner.cancel(job.id)).rejects.toThrow(failure);
    expect(client.cancel).toHaveBeenCalledExactlyOnceWith('remote');
    expect(store.get(job.id)).toMatchObject({ remoteUncertain: true, promptId: 'remote', cancelRequested: false });
    expect(new FileH3JobStore(filename).get(job.id)).toEqual(store.get(job.id));
    await expect(runner.enqueue({ prompt: 'new' })).rejects.toThrow('H3_REMOTE_STATE_UNCONFIRMED');
    expect(client.generate).not.toHaveBeenCalled();
  });
});
