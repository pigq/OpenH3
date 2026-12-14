import { createHmac } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { bindPaperApproval } from '../../../../../packages/web-host/src/paper-approval';

const id = '01941ab2-56ea-7977-b9b5-0faacf66f5ab';
function notice(key: string) {
  const payload = Buffer.from(JSON.stringify({ id, plot: true, texts: 8 })).toString('base64');
  const message = 'OPENH3_PAPERBANANA_V1 ' + payload;
  return message + ' ' + createHmac('sha256', key).update(message).digest('base64') + '\n';
}

describe('private Paper Figures approval', () => {
  it('only presents authentic requests and keeps split frames out of logs', async () => {
    const pipe = new PassThrough();
    const confirm = vi.fn().mockResolvedValue(true);
    const accept = bindPaperApproval(pipe, 'fixture', confirm);
    expect(accept(Buffer.from('ready\n' + notice('other'))).toString()).toBe('ready\n');
    expect(confirm).not.toHaveBeenCalled();
    const parts = [...notice('fixture')].map((c) => accept(Buffer.from(c)));
    expect(Buffer.concat(parts).length).toBe(0);
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ plot: true, texts: 8 });
    await vi.waitFor(() => expect(pipe.readableLength).toBeGreaterThan(0));
    expect(pipe.read().toString()).toBe(id + ' approve\n');
  });

  it('denies dialog errors and suppresses concurrent prompts', async () => {
    const pipe = new PassThrough();
    const confirm = vi.fn().mockRejectedValue(new Error('dialog closed'));
    const accept = bindPaperApproval(pipe, 'fixture', confirm);
    accept(Buffer.from(notice('fixture') + notice('fixture')));
    expect(confirm).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(pipe.readableLength).toBeGreaterThan(0));
    expect(pipe.read().toString()).toBe(id + ' cancel\n');
  });
});
