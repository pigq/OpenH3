/* eslint-disable no-await-in-loop -- Process files and fallback encoders serially to bound peak memory. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

type ReferenceRole = 'first_frame' | 'last_frame' | 'reference';
type ReferenceImage = { path: string; role: ReferenceRole };
type ReferenceLimits = { max_count: number; max_bytes: number; max_total_bytes: number; mime_types: string[] };
type PreparedReference = { mime_type: 'image/png' | 'image/jpeg' | 'image/webp'; data: string; role: ReferenceRole };

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_INPUT_PIXELS = 64_000_000;
const DECODE_OPTIONS = { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning' as const, sequentialRead: true };

class ReferenceImageError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function failure(code: string): ReferenceImageError {
  return new ReferenceImageError(code);
}

function validatePath(filename: string): void {
  if (
    typeof filename !== 'string' ||
    filename.length === 0 ||
    filename.trim() !== filename ||
    Array.from(filename).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    /^[\\/]{2}/.test(filename) ||
    filename.replace(/^[a-z]:[\\/]/i, '').includes(':')
  )
    throw failure('CLOUD_MEDIA_INPUT_INVALID');
}

function checkWithinWorkspace(root: string, filename: string): void {
  const relative = path.relative(root, filename);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw failure('CLOUD_MEDIA_REFERENCE_OUTSIDE_WORKSPACE');
}

async function readSource(root: string, filename: string): Promise<Buffer> {
  validatePath(filename);
  if (filename.split(/[\\/]/).includes('..')) throw failure('CLOUD_MEDIA_REFERENCE_OUTSIDE_WORKSPACE');
  const real = await fs.realpath(path.resolve(root, filename));
  checkWithinWorkspace(root, real);
  const initial = await fs.lstat(real);
  if (!initial.isFile()) throw failure('CLOUD_MEDIA_INPUT_INVALID');
  if (initial.size > MAX_SOURCE_BYTES) throw failure('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
  // Open the validated regular file once; a replacement must not redirect the read.
  const handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino)
      throw failure('CLOUD_MEDIA_INPUT_INVALID');
    if (opened.size > MAX_SOURCE_BYTES) throw failure('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
    checkWithinWorkspace(root, await fs.realpath(real));
    // One extra byte detects growth without permitting an unbounded readFile allocation.
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const final = await handle.stat();
    if (length !== opened.size || final.size !== opened.size || final.mtimeMs !== opened.mtimeMs)
      throw failure('CLOUD_MEDIA_INPUT_INVALID');
    checkWithinWorkspace(root, await fs.realpath(real));
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** Prepare ordered workspace images for the cloud account media transport. */
export async function prepareAccountReferences(
  workspace: string,
  references: ReferenceImage[],
  limits: ReferenceLimits
): Promise<PreparedReference[]> {
  try {
    validatePath(workspace);
    if (
      !Array.isArray(references) ||
      !limits ||
      ![limits.max_count, limits.max_bytes, limits.max_total_bytes].every(
        (value) => Number.isSafeInteger(value) && value >= 0
      ) ||
      !Array.isArray(limits.mime_types) ||
      !limits.mime_types.every((mime) => typeof mime === 'string') ||
      references.some((reference) => !reference || !['first_frame', 'last_frame', 'reference'].includes(reference.role))
    )
      throw failure('CLOUD_MEDIA_INPUT_INVALID');
    if (references.length > limits.max_count) throw failure('CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED');
    if (references.length === 0) return [];
    const root = await fs.realpath(workspace);
    if (!(await fs.stat(root)).isDirectory()) throw failure('CLOUD_MEDIA_INPUT_INVALID');
    const maxBytes = Math.min(MAX_IMAGE_BYTES, limits.max_bytes);
    let totalBytes = 0;
    const candidatesByImage: Array<Array<{ reference: PreparedReference; bytes: number }>> = [];
    for (const reference of references) {
      const source = await readSource(root, reference.path);
      if (/^\s*</.test(source.subarray(0, 256).toString('utf8')))
        throw failure('CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED');
      const metadata = await sharp(source, DECODE_OPTIONS).metadata();
      if (!metadata.format || !['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages ?? 1) > 1)
        throw failure('CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED');
      if (!metadata.width || !metadata.height) throw failure('CLOUD_MEDIA_INPUT_INVALID');
      if (metadata.width * metadata.height > MAX_INPUT_PIXELS) throw failure('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
      const edge = reference.role === 'reference' ? 2048 : 2560;
      const image = sharp(source, DECODE_OPTIONS)
        .rotate()
        .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true });
      const candidates: PreparedReference['mime_type'][] = metadata.hasAlpha
        ? ['image/png', 'image/webp']
        : limits.mime_types.includes('image/jpeg')
          ? ['image/jpeg', 'image/webp', 'image/png']
          : ['image/png', 'image/webp'];
      const allowed = candidates.filter((mime) => limits.mime_types.includes(mime));
      if (allowed.length === 0) throw failure('CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED');
      const encoded: Array<{ reference: PreparedReference; bytes: number }> = [];
      for (const mime of allowed) {
        const encoder = image.clone();
        const bytes = await (
          mime === 'image/jpeg'
            ? encoder.jpeg({ quality: 90 })
            : mime === 'image/png'
              ? encoder.png()
              : encoder.webp({ quality: 90 })
        ).toBuffer();
        if (bytes.byteLength <= maxBytes) {
          encoded.push({
            reference: { mime_type: mime, data: bytes.toString('base64'), role: reference.role },
            bytes: bytes.byteLength,
          });
        }
      }
      if (!encoded.length) throw failure('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
      totalBytes += encoded[0].bytes;
      candidatesByImage.push(encoded);
    }
    const selected = candidatesByImage.map((candidates) => candidates[0]);
    // Prefer the original encoder order. Revisit earlier images only when later
    // alternatives cannot make the complete ordered batch fit its shared budget.
    for (let index = selected.length - 1; totalBytes > limits.max_total_bytes && index >= 0; index--) {
      const smallest = candidatesByImage[index].reduce((best, candidate) =>
        candidate.bytes < best.bytes ? candidate : best
      );
      totalBytes -= selected[index].bytes - smallest.bytes;
      selected[index] = smallest;
    }
    if (totalBytes > limits.max_total_bytes) throw failure('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
    return selected.map(({ reference }) => reference);
  } catch (error) {
    if (error instanceof ReferenceImageError) throw error;
    if (error instanceof Error && error.message.includes('pixel limit'))
      throw failure('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
    throw failure('CLOUD_MEDIA_INPUT_INVALID');
  }
}
