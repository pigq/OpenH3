import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inferH3Mode, normalizeH3GenerationSpec, type H3Job } from '@/common/chat/document/h3Job';

export interface H3JobStore {
  get(id: string): H3Job | undefined;
  create(job: H3Job): H3Job;
  update(id: string, patch: Partial<H3Job>): H3Job;
  listActive(): H3Job[];
  listBlocked(): H3Job[];
}

export class FileH3JobStore implements H3JobStore {
  private readonly jobs = new Map<string, H3Job>();
  constructor(private readonly filename: string) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    if (fs.existsSync(filename)) {
      for (const job of JSON.parse(fs.readFileSync(filename, 'utf8')) as H3Job[]) {
        const spec = normalizeH3GenerationSpec(job.spec);
        this.jobs.set(job.id, { ...job, spec, resolvedMode: inferH3Mode(spec) });
      }
    }
  }
  get(id: string): H3Job | undefined {
    return this.jobs.get(id);
  }
  create(job: H3Job): H3Job {
    this.flush(new Map(this.jobs).set(job.id, job));
    this.jobs.set(job.id, job);
    return job;
  }
  update(id: string, patch: Partial<H3Job>): H3Job {
    const current = this.jobs.get(id);
    if (!current) throw new Error('H3_JOB_NOT_FOUND');
    const next = { ...current, ...patch };
    this.flush(new Map(this.jobs).set(id, next));
    this.jobs.set(id, next);
    return next;
  }
  listActive(): H3Job[] {
    return [...this.jobs.values()].filter((job) => ['queued', 'running'].includes(job.status));
  }
  listBlocked(): H3Job[] {
    return [...this.jobs.values()].filter((job) => job.remoteUncertain);
  }
  private flush(jobs: ReadonlyMap<string, H3Job>): void {
    const temporary = `${this.filename}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify([...jobs.values()], null, 2), { flag: 'wx', mode: 0o600 });
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(temporary, this.filename);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 5)
            throw error;
          // Retry only replacement while Windows readers briefly hold the target.
          // Keep the committed remote-task fence intact until persistence succeeds.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
        }
      }
    } finally {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
        // Temporary cleanup must not hide a failed commit or remove the live file.
      }
    }
  }
}
