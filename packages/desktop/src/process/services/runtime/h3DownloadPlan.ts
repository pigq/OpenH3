import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import workflows from './h3EmbeddedWorkflows.json';
import {
  matlowaiCompleteOfflineBundle,
  MATLOWAI_ARCHIVE_EXTRACTOR,
  MATLOWAI_CUSTOM_NODE_ARCHIVES,
  MATLOWAI_PORTABLE_RUNTIME_ARCHIVE,
  MATLOWAI_RUNTIME_DEPENDENCIES,
  type H3OfflineFile,
} from './h3OfflineBundle';
import { H3_MATLOWAI_COMFY_MODEL_MANIFEST } from './h3Profiles';

export type H3DownloadFile = H3OfflineFile & { url?: string; urls?: string[]; embeddedBase64?: string };
export type H3SourceConfig = { baseUrls?: string[]; publicSources?: boolean };

// ModelScope file metadata matched every pinned digest and size on 2026-11-26.
// Transfers still verify the complete payload before it can enter the runtime.
export const VERIFIED_H3_MODELSCOPE_SOURCES = [
  {
    sha256: '4262e4e9963c553fa00016bbe83961407a4fc0a888be95fd836c8d4f2304e48b',
    sizeBytes: 20980178976,
    url: 'https://modelscope.cn/models/MATLOWAI/minimax-h3-fused-turbo-int8-convrot/resolve/b9b760b733f00de9f84de9c9bc5d0b0dcad0be14/diffusion_models/minimax_h3_fused_refdelta_r1024_turbo8_mystic07_int8_convrot.safetensors',
  },
  {
    sha256: '9bb2d96f218c76babd85e0611b85ca8fb330a90546c01a0005e8a58a59593410',
    sizeBytes: 3171670912,
    url: 'https://modelscope.cn/models/Kijai/MiniMax-H3-experimental/resolve/f9f6a3e4ae8d763fcc20214a4c685ad1751aebd8/minimax_h3_video_vae_int8_convrot.safetensors',
  },
  {
    sha256: '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48',
    sizeBytes: 605254808,
    url: 'https://modelscope.cn/models/Comfy-Org/MiniMax-H3/resolve/dcdcca14e93e72d8cba0b6312771cf0779e85cc1/vae/minimax_h3_audio_vae_fp32.safetensors',
  },
  {
    sha256: '35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6',
    sizeBytes: 15687142551,
    url: 'https://modelscope.cn/models/Comfy-Org/MiniMax-H3/resolve/160418ce87d04db418a33a0dbe904d5a2d774e3f/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
  },
];
export function buildH3DownloadPlan(config: H3SourceConfig = {}) {
  const bases = config.baseUrls ?? [];
  if (bases.length > 8) throw new Error('H3_DOWNLOAD_SOURCE_CONFIG_INVALID');
  for (const base of bases) {
    const parsed = new URL(base);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error('H3_DOWNLOAD_SOURCE_CONFIG_INVALID');
  }
  const urls: Record<string, string> = {
    [H3_MATLOWAI_COMFY_MODEL_MANIFEST.relativePath]: H3_MATLOWAI_COMFY_MODEL_MANIFEST.url,
    [MATLOWAI_PORTABLE_RUNTIME_ARCHIVE.relativePath]: MATLOWAI_PORTABLE_RUNTIME_ARCHIVE.source,
    [MATLOWAI_ARCHIVE_EXTRACTOR.relativePath]: MATLOWAI_ARCHIVE_EXTRACTOR.source,
  };
  for (const node of MATLOWAI_CUSTOM_NODE_ARCHIVES)
    urls[node.relativePath] = `${node.source}/archive/${node.revision}.zip`;
  for (const asset of MATLOWAI_RUNTIME_DEPENDENCIES) {
    if (!asset.relativePath.startsWith('models/')) continue;
    const remotePath =
      asset.id === 'h3-video-vae'
        ? path.posix.basename(asset.relativePath)
        : asset.relativePath.replace(/^models\//, '');
    urls[asset.relativePath] = `https://huggingface.co/${asset.source}/resolve/${asset.revision}/${remotePath}`;
  }
  const embedded: Record<string, string> = workflows;
  const files: H3DownloadFile[] = matlowaiCompleteOfflineBundle().files.map((file) => {
    if (embedded[file.relativePath]) return { ...file, embeddedBase64: embedded[file.relativePath] };
    if (!urls[file.relativePath]) throw new Error(`H3_DOWNLOAD_SOURCE_MISSING:${file.relativePath}`);
    const origin = urls[file.relativePath];
    const candidates = bases.map(
      (base) => base.replace(/\/$/, '') + '/' + file.relativePath.split('/').map(encodeURIComponent).join('/')
    );
    if (config.publicSources !== false) {
      candidates.push(
        ...VERIFIED_H3_MODELSCOPE_SOURCES.filter(
          (source) => source.sha256 === file.sha256 && source.sizeBytes === file.sizeBytes
        ).map((source) => source.url)
      );
      const host = new URL(origin).hostname;
      if (host === 'huggingface.co')
        candidates.push(origin.replace('https://huggingface.co/', 'https://hf-mirror.com/'));
      const node = MATLOWAI_CUSTOM_NODE_ARCHIVES.find((entry) => entry.relativePath === file.relativePath);
      if (node) {
        const repository = new URL(node.source).pathname;
        candidates.push(`https://codeload.github.com${repository}/zip/${node.revision}`);
      }
      const release = [MATLOWAI_PORTABLE_RUNTIME_ARCHIVE, MATLOWAI_ARCHIVE_EXTRACTOR].find(
        (entry) => entry.relativePath === file.relativePath
      );
      if (release) candidates.push(release.releaseAssetUrl);
      // These are fixed release/commit archives from the offline manifest.
      // The same pinned SHA-256 and size apply regardless of transport.
      if (host === 'github.com') {
        if (file.relativePath === MATLOWAI_PORTABLE_RUNTIME_ARCHIVE.relativePath)
          candidates.push(`https://gh-proxy.com/${origin}`);
        candidates.push(`https://ghproxy.net/${origin}`);
      }
      candidates.push(origin);
    }
    if (!candidates.length)
      throw new Error('H3_DOWNLOAD_NO_SOURCE: configure a LAN bundle server or use offline installation');
    return { ...file, url: origin, urls: [...new Set(candidates)] };
  });
  // Check the runtime and node sources before starting tens of gigabytes of weight downloads.
  files.sort((a, b) => Number(a.relativePath.startsWith('models/')) - Number(b.relativePath.startsWith('models/')));
  return { files, totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0), reserveBytes: 15 * 2 ** 30 };
}

function plainFile(filename: string): fs.Stats | undefined {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  return stat?.isFile() ? stat : undefined;
}

function receiptPath(destination: string): string {
  return `${destination}.h3-verified.json`;
}

function downloadIdentity(file: H3DownloadFile, stat: fs.Stats) {
  return {
    sha256: file.sha256,
    size: stat.size,
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

/** Record a completed download for space estimates only. The installer still checks the payload. */
export function recordH3VerifiedDownload(bundleRoot: string, file: H3DownloadFile): void {
  const destination = path.join(bundleRoot, file.relativePath);
  const receipt = receiptPath(destination);
  const temporary = `${receipt}.${randomUUID()}.tmp`;
  try {
    const stat = plainFile(destination);
    if (!stat || stat.size !== file.sizeBytes) return;
    fs.writeFileSync(temporary, JSON.stringify(downloadIdentity(file, stat)), { flag: 'wx' });
    fs.renameSync(temporary, receipt);
  } catch {
    // An unwritable or interrupted receipt only affects the next estimate.
    try {
      fs.unlinkSync(temporary);
    } catch {
      // No temporary file was committed.
    }
  }
}

function hasVerifiedDownload(destination: string, file: H3DownloadFile): boolean {
  const receipt = receiptPath(destination);
  try {
    const stat = plainFile(destination);
    const proof = plainFile(receipt);
    if (stat?.size !== file.sizeBytes || !proof || proof.size > 4096) return false;
    const identity = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    return Object.entries(downloadIdentity(file, stat)).every(([key, value]) => identity?.[key] === value);
  } catch {
    return false;
  }
}

/** Estimate additional disk use and expected remaining network transfer from the pinned manifest. */
export function inspectH3DownloadSpace(bundleRoot: string, plan = buildH3DownloadPlan()) {
  let ancestor = path.resolve(bundleRoot);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error('H3_DISK_NOT_FOUND');
    ancestor = parent;
  }
  const disk = fs.statfsSync(ancestor);
  const device = fs.statSync(ancestor).dev;
  const freeBytes = disk.bavail * disk.bsize;
  let downloadBytes = 0;
  let requiredBytes = plan.reserveBytes;
  for (const file of plan.files) {
    const destination = path.join(bundleRoot, file.relativePath);
    if (!file.embeddedBase64 && hasVerifiedDownload(destination, file)) continue;
    const partial = plainFile(`${destination}.part`);
    // Sparse or linked data may occupy less reusable disk space than its logical length.
    const allocated =
      partial && partial.dev === device && partial.nlink === 1
        ? Math.min(file.sizeBytes, partial.size, partial.blocks * 512)
        : 0;
    requiredBytes += file.sizeBytes - allocated;
    if (!file.embeddedBase64) {
      const resumable = partial && partial.size <= file.sizeBytes ? partial.size : 0;
      downloadBytes += file.sizeBytes - resumable;
    }
  }
  return {
    freeBytes,
    requiredBytes,
    downloadBytes,
    reserveBytes: plan.reserveBytes,
    enough: freeBytes >= requiredBytes,
  };
}
