import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { downloadH3, downloadH3FromSources, fetchH3Download } from '@/process/services/runtime/h3Downloader';

describe('H3 downloader', () => {
  it('resumes a cleanly terminated short transfer and verifies the complete file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-short-transfer-'));
    const destination = path.join(root, 'archive.bin');
    const ranges: Array<string | null> = [];
    try {
      const result = await downloadH3FromSources(
        {
          url: 'https://api.github.com/repos/example/runtime/releases/assets/123',
          destination,
          sizeBytes: 6,
          sha256: createHash('sha256').update('abcdef').digest('hex'),
        },
        {
          retryDelayMs: 0,
          fetchImpl: async (_url, init) => {
            const headers = new Headers(init?.headers);
            expect(headers.get('Accept')).toBe('application/octet-stream');
            ranges.push(headers.get('Range'));
            return ranges.length === 1
              ? new Response('abc')
              : new Response('def', {
                  status: 206,
                  headers: { 'content-range': 'bytes 3-5/6' },
                });
          },
        }
      );
      expect(ranges).toEqual([null, 'bytes=3-']);
      expect(result).toMatchObject({ status: 'verified', bytes: 6, resumedBytes: 3 });
      expect(fs.readFileSync(destination, 'utf8')).toBe('abcdef');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('preserves HEAD and a manual redirect when probing through a proxy', async () => {
    const requests: string[] = [];
    const proxy = http.createServer();
    proxy.on('connect', (_request, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', (data) => {
        const line = data.toString().split('\r\n')[0];
        requests.push(line);
        const headers = line.includes(' /model ')
          ? '302 Found\r\nLocation: /cdn\r\nX-Linked-Size: 6000000000'
          : '200 OK';
        socket.end(`HTTP/1.1 ${headers}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      });
    });
    proxy.listen(0, '127.0.0.1');
    try {
      await once(proxy, 'listening');
      const address = proxy.address();
      if (!address || typeof address === 'string') throw new Error('Proxy did not open a TCP listener');
      const result = await fetchH3Download(
        'http://repository.invalid/model',
        { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2000) },
        `http://127.0.0.1:${address.port}`
      );
      expect(requests).toEqual(['HEAD /model HTTP/1.1']);
      expect(result.status).toBe(302);
      expect(result.headers.get('x-linked-size')).toBe('6000000000');
      expect(result.body).toBeNull();
    } finally {
      proxy.close();
    }
  });
  it('retains reported bytes when paused from the progress callback', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-progress-pause-'));
    const destination = path.join(root, 'model.bin');
    const controller = new AbortController();
    let reported = 0;
    try {
      await expect(
        downloadH3(
          { url: 'https://example.com/model.bin', destination, sizeBytes: 1024 },
          {
            signal: controller.signal,
            fetchImpl: async () =>
              new Response(
                new ReadableStream({
                  start(stream) {
                    stream.enqueue(new Uint8Array(256));
                  },
                })
              ),
            onProgress: (bytes) => {
              reported = bytes;
              controller.abort();
            },
          }
        )
      ).rejects.toThrow();
      expect(reported).toBeGreaterThan(0);
      expect(fs.statSync(destination + '.part').size).toBe(reported);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('supports dry-run without touching the destination', async () => {
    const result = await downloadH3(
      { url: 'https://example.com/model.bin', destination: path.resolve('model.bin'), sizeBytes: 10 },
      { dryRun: true }
    );
    expect(result).toMatchObject({ status: 'dry-run', bytes: 10 });
  });
  it('rejects unsafe URLs and relative destinations', async () => {
    await expect(
      downloadH3({ url: 'file:///model.bin', destination: path.resolve('model.bin') }, { dryRun: true })
    ).rejects.toThrow('SCHEME');
    await expect(
      downloadH3({ url: 'https://example.com/model.bin', destination: 'model.bin' }, { dryRun: true })
    ).rejects.toThrow('ABSOLUTE');
  });
});
