import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  buildH3DownloadPlan,
  inspectH3DownloadSpace,
  recordH3VerifiedDownload,
} from '@/process/services/runtime/h3DownloadPlan';
import { matlowaiCompleteOfflineBundle } from '@/process/services/runtime/h3OfflineBundle';
import { createLegacyH3InstallPlan } from '@/process/services/media/comfy/planning/legacyInstallPlan';
import { loadComfyInstallCatalog } from '@/process/services/media/comfy/planning/catalog';
import type { ComfyEnvironmentReport } from '@/process/services/media/comfy/discovery/environment';
it('covers every pinned dependency without HTML or floating model revisions', () => {
  const plan = buildH3DownloadPlan();
  expect(plan.files.map((f) => f.relativePath).sort()).toEqual(
    matlowaiCompleteOfflineBundle()
      .files.map((f) => f.relativePath)
      .sort()
  );
  for (const file of plan.files) {
    expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Boolean(file.url) !== Boolean(file.embeddedBase64)).toBe(true);
    if (file.url) expect(file.url).not.toContain('.html');
    if (file.url?.includes('huggingface')) expect(file.url).toMatch(/resolve\/[a-f0-9]{40}\//);
  }
  expect(plan.totalBytes).toBeGreaterThan(42_000_000_000);
  expect(plan.reserveBytes).toBeGreaterThanOrEqual(15 * 2 ** 30);
});
it('embedded workflows retain original bytes and hashes', async () => {
  const { createHash } = await import('node:crypto');
  const files = buildH3DownloadPlan().files.filter((f) => f.embeddedBase64);
  expect(files).toHaveLength(3);
  for (const file of files) {
    const bytes = Buffer.from(file.embeddedBase64!, 'base64');
    expect(bytes.length).toBe(file.sizeBytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
  }
});

it('supports a fully isolated LAN source for models, runtime and node archives', () => {
  const plan = buildH3DownloadPlan({ baseUrls: ['http://192.168.1.20/h3'], publicSources: false });
  for (const file of plan.files.filter((f) => !f.embeddedBase64)) {
    expect(file.urls).toEqual([
      'http://192.168.1.20/h3/' + file.relativePath.split('/').map(encodeURIComponent).join('/'),
    ]);
  }
});
it('keeps pinned hashes when adding mirrors and refuses an empty isolated source list', () => {
  const file = buildH3DownloadPlan().files.find((f) => f.url?.includes('huggingface.co'))!;
  expect(file.urls?.[0]).toContain('https://modelscope.cn/models/');
  expect(file.urls?.[1]).toContain('https://hf-mirror.com/');
  expect(file.urls?.[2]).toBe(file.url);
  expect(() => buildH3DownloadPlan({ publicSources: false })).toThrow('NO_SOURCE');
});

it('prefers pinned ModelScope copies for every H3 weight without changing their bytes', () => {
  const weights = buildH3DownloadPlan().files.filter((file) => file.relativePath.startsWith('models/'));
  expect(weights).toHaveLength(4);
  for (const file of weights) {
    expect(file.urls?.[0]).toMatch(/^https:\/\/modelscope.cn\/models\/[^/]+\/[^/]+\/resolve\/[a-f0-9]{40}\//);
    const original = matlowaiCompleteOfflineBundle().files.find((item) => item.relativePath === file.relativePath);
    expect(file.sha256).toBe(original?.sha256);
    expect(file.sizeBytes).toBe(original?.sizeBytes);
  }
  const vae = weights.find((file) => file.relativePath.endsWith('minimax_h3_video_vae_int8_convrot.safetensors'))!;
  expect(vae.sizeBytes).toBe(3171670912);
  expect(vae.sha256).toBe('9bb2d96f218c76babd85e0611b85ca8fb330a90546c01a0005e8a58a59593410');
  expect(vae.url).toContain(
    'huggingface.co/Kijai/MiniMax-H3-experimental/resolve/43680538b2fc75274b1852b41b1e9cc7956b5dfb/'
  );
  expect(vae.urls?.join(' ')).not.toContain('GuangyuanSD');
});

it('keeps a configured LAN first and preserves the source list in the managed H3 plan', () => {
  const download = buildH3DownloadPlan({ baseUrls: ['http://192.168.1.20/h3'] });
  for (const file of download.files.filter((file) => file.relativePath.startsWith('models/'))) {
    expect(file.urls?.[0]).toContain('http://192.168.1.20/h3/');
    expect(file.urls?.[1]).toContain('https://modelscope.cn/models/');
  }
  const candidate = loadComfyInstallCatalog().candidates.find(
    (item) => item.id === 'h3-matlowai-existing-bundle-discovery'
  )!;
  const report = {
    machine: {
      os: 'win32',
      arch: 'x64',
      freeMemoryBytes: 128 * 2 ** 30,
      gpus: [{ vendor: 'nvidia', computeCapability: '12.0', driver: '610.88', freeMemoryBytes: 16 * 2 ** 30 }],
      disk: { freeBytes: 512 * 2 ** 30 },
    },
  } as ComfyEnvironmentReport;
  const plan = createLegacyH3InstallPlan(path.resolve('h3-tests'), candidate, report);
  for (const component of plan.components) {
    expect(component.sourceUrls?.[0]).toContain('https://modelscope.cn/models/');
    expect(component.sha256).toBe(
      candidate.components instanceof Array
        ? candidate.components.find((item) => item.role === component.role)?.sha256
        : undefined
    );
  }
});

it('tries pinned runtime sources and the matching extractor before downloading weights', () => {
  const files = buildH3DownloadPlan().files.filter((file) => file.url?.startsWith('https://github.com/'));
  expect(files).toHaveLength(5);
  for (const file of files) {
    expect(file.urls).toContain(`https://ghproxy.net/${file.url}`);
    expect(file.urls?.at(-1)).toBe(file.url);
    expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(files.find((file) => file.relativePath === 'runtime/7zr.exe')?.url).toBe(
    'https://github.com/ip7z/7zip/releases/download/26.03/7zr.exe'
  );
  const planned = buildH3DownloadPlan().files;
  expect(planned.indexOf(planned.find((file) => file.relativePath === 'runtime/7zr.exe')!)).toBeLessThan(
    planned.findIndex((file) => file.relativePath.startsWith('models/'))
  );
});

it('budgets pinned network assets separately from embedded workflows', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-download-space-'));
  try {
    const plan = buildH3DownloadPlan();
    const space = inspectH3DownloadSpace(root);
    const networkBytes = plan.files
      .filter((file) => !file.embeddedBase64)
      .reduce((sum, file) => sum + file.sizeBytes, 0);
    expect(space.downloadBytes).toBe(networkBytes);
    expect(space.requiredBytes).toBe(plan.totalBytes + plan.reserveBytes);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

it('permits resuming on the remaining space using allocated partials and a verified download', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-download-resume-'));
  const plan = buildH3DownloadPlan();
  const completeContents = Buffer.alloc(8192, 1);
  const networkFile = plan.files.find((file) => file.url)!;
  const completed = { ...networkFile, relativePath: 'completed.bin', sizeBytes: completeContents.length };
  const pending = { ...networkFile, relativePath: 'pending.bin', sizeBytes: 16384 };
  const resumePlan = { ...plan, files: [completed, pending], totalBytes: completed.sizeBytes + pending.sizeBytes };
  const pretendDisk = vi.spyOn(fs, 'statfsSync');
  try {
    const completePath = path.join(root, completed.relativePath);
    fs.writeFileSync(completePath, completeContents);
    recordH3VerifiedDownload(root, completed);
    fs.writeFileSync(path.join(root, pending.relativePath + '.part'), Buffer.alloc(8192, 2));
    pretendDisk.mockReturnValue({ bavail: resumePlan.reserveBytes + 8192, bsize: 1 } as fs.StatsFs);
    expect(inspectH3DownloadSpace(root, resumePlan)).toMatchObject({
      downloadBytes: 8192,
      requiredBytes: resumePlan.reserveBytes + 8192,
      enough: true,
    });

    // Replacements at the same size must not inherit a checksum receipt.
    fs.writeFileSync(completePath, Buffer.alloc(8192, 3));
    fs.utimesSync(completePath, new Date(100_000), new Date(100_000));
    expect(inspectH3DownloadSpace(root, resumePlan)).toMatchObject({
      downloadBytes: 16384,
      requiredBytes: resumePlan.reserveBytes + 16384,
      enough: false,
    });
  } finally {
    pretendDisk.mockRestore();
    fs.rmSync(root, { recursive: true });
  }
});
