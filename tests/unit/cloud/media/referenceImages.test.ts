/* eslint-disable no-await-in-loop -- Keep native image fixtures serial to bound memory in test workers. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareAccountReferences } from '@process/services/media/cloud/referenceImages';

const MIB = 1024 * 1024;
const limits = {
  max_count: 9,
  max_bytes: 4 * MIB,
  max_total_bytes: 24 * MIB,
  mime_types: ['image/jpeg', 'image/png', 'image/webp'],
};
let directory: string;
let workspace: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'account-reference-'));
  workspace = path.join(directory, 'workspace');
  await fs.mkdir(workspace);
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

async function save(name: string, bytes: Buffer): Promise<string> {
  const filename = path.join(workspace, name);
  await fs.writeFile(filename, bytes);
  return filename;
}

function noise(width: number, height: number, channels: 3 | 4 = 3): Buffer {
  const bytes = Buffer.alloc(width * height * channels);
  let state = 1;
  for (let index = 0; index < bytes.length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state & 255;
  }
  return bytes;
}

describe('account media reference preparation', () => {
  it('resizes without cropping, encodes opaque photos as JPEG, and leaves the source unchanged', async () => {
    const source = await sharp({ create: { width: 3600, height: 2400, channels: 3, background: '#8b5033' } })
      .png()
      .toBuffer();
    const filename = await save('photo.png', source);
    const [reference] = await prepareAccountReferences(workspace, [{ path: filename, role: 'reference' }], limits);
    expect(reference.mime_type).toBe('image/jpeg');
    expect(reference.data).not.toContain('data:');
    const metadata = await sharp(Buffer.from(reference.data, 'base64')).metadata();
    expect(metadata).toMatchObject({ format: 'jpeg', width: 2048, height: 1365, hasAlpha: false });
    expect((await fs.readFile(filename)).equals(source)).toBe(true);
  });

  it('uses the larger first/last frame bound and keeps every reference in order', async () => {
    const source = await sharp({ create: { width: 5000, height: 2000, channels: 3, background: '#4488cc' } })
      .png()
      .toBuffer();
    const filename = await save('frame', source);
    const input = [
      { path: filename, role: 'first_frame' as const },
      { path: filename, role: 'reference' as const },
      { path: filename, role: 'last_frame' as const },
    ];
    const result = await prepareAccountReferences(workspace, input, limits);
    expect(result.map((reference) => reference.role)).toEqual(['first_frame', 'reference', 'last_frame']);
    const metadata = await Promise.all(
      result.map((reference) => sharp(Buffer.from(reference.data, 'base64')).metadata())
    );
    expect(metadata.map(({ width, height }) => [width, height])).toEqual([
      [2560, 1024],
      [2048, 819],
      [2560, 1024],
    ]);
  });

  it('preserves the supplied order of distinct reference images', async () => {
    const inputs = [
      { name: 'z-last.png', background: '#ff0000', channel: 0 },
      { name: 'a-first.png', background: '#0000ff', channel: 2 },
      { name: 'm-middle.png', background: '#00ff00', channel: 1 },
    ];
    for (const input of inputs)
      await save(
        input.name,
        await sharp({ create: { width: 16, height: 16, channels: 3, background: input.background } })
          .png()
          .toBuffer()
      );
    const result = await prepareAccountReferences(
      workspace,
      inputs.map((input) => ({ path: input.name, role: 'reference' })),
      limits
    );
    expect(result).toHaveLength(3);
    for (const [index, reference] of result.entries()) {
      const pixels = await sharp(Buffer.from(reference.data, 'base64')).raw().toBuffer();
      expect(pixels[inputs[index].channel]).toBeGreaterThan(240);
      expect(reference.role).toBe('reference');
    }
  });

  it('auto-orients pixels and does not upscale a small photograph', async () => {
    const pixels = Buffer.alloc(400 * 200 * 3);
    for (let index = 0; index < 400 * 200; index++) pixels[index * 3 + (index % 400 < 200 ? 0 : 2)] = 255;
    const source = await sharp(pixels, { raw: { width: 400, height: 200, channels: 3 } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    await save('rotated.jpg', source);
    const [reference] = await prepareAccountReferences(workspace, [{ path: 'rotated.jpg', role: 'reference' }], limits);
    const output = sharp(Buffer.from(reference.data, 'base64'));
    expect(await output.metadata()).toMatchObject({ width: 200, height: 400 });
    const { data, info } = await output.raw().toBuffer({ resolveWithObject: true });
    const top = (50 * info.width + 100) * info.channels;
    const bottom = (350 * info.width + 100) * info.channels;
    expect(data[top]).toBeGreaterThan(240);
    expect(data[top + 2]).toBeLessThan(15);
    expect(data[bottom]).toBeLessThan(15);
    expect(data[bottom + 2]).toBeGreaterThan(240);
  });

  it('accepts a real phone-sized photograph above the raw 4 MiB upload budget', async () => {
    const source = await sharp(noise(3000, 2400), { raw: { width: 3000, height: 2400, channels: 3 } })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .toBuffer();
    expect(source.byteLength).toBeGreaterThan(4 * MIB);
    const filename = await save('phone.jpg', source);
    const [reference] = await prepareAccountReferences(workspace, [{ path: filename, role: 'reference' }], limits);
    const bytes = Buffer.from(reference.data, 'base64');
    expect(bytes.byteLength).toBeLessThanOrEqual(4 * MIB);
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 2048, height: 1638, format: 'jpeg' });
    expect((await fs.readFile(filename)).equals(source)).toBe(true);
  });

  it('preserves transparency with PNG when it fits', async () => {
    const source = await sharp({ create: { width: 64, height: 32, channels: 4, background: '#ff003380' } })
      .png()
      .toBuffer();
    await save('transparent.png', source);
    const [reference] = await prepareAccountReferences(
      workspace,
      [{ path: 'transparent.png', role: 'reference' }],
      limits
    );
    expect(reference.mime_type).toBe('image/png');
    const bytes = Buffer.from(reference.data, 'base64');
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 64, height: 32, hasAlpha: true });
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    expect(data[info.channels - 1]).toBe(128);
  });

  it('falls back to WebP for transparency when PNG exceeds the catalog byte bound', async () => {
    const pixels = noise(256, 256, 4);
    for (let index = 3; index < pixels.length; index += 4) pixels[index] = 128;
    const source = await sharp(pixels, { raw: { width: 256, height: 256, channels: 4 } })
      .png()
      .toBuffer();
    expect(source.byteLength).toBeGreaterThan(100000);
    await save('transparent-noise.png', source);
    const [reference] = await prepareAccountReferences(
      workspace,
      [{ path: 'transparent-noise.png', role: 'reference' }],
      { ...limits, max_bytes: 100000 }
    );
    const bytes = Buffer.from(reference.data, 'base64');
    expect(reference.mime_type).toBe('image/webp');
    expect(bytes.byteLength).toBeLessThanOrEqual(100000);
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 256, height: 256, hasAlpha: true });
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    expect(data[info.channels - 1]).toBe(128);
  });

  it('honors catalog output MIME restrictions without discarding alpha', async () => {
    await save(
      'opaque.png',
      await sharp({ create: { width: 32, height: 16, channels: 3, background: '#abcdef' } })
        .png()
        .toBuffer()
    );
    for (const [mime, format] of [
      ['image/png', 'png'],
      ['image/webp', 'webp'],
    ]) {
      const [reference] = await prepareAccountReferences(workspace, [{ path: 'opaque.png', role: 'reference' }], {
        ...limits,
        mime_types: [mime],
      });
      expect(reference.mime_type).toBe(mime);
      expect(await sharp(Buffer.from(reference.data, 'base64')).metadata()).toMatchObject({ format });
    }
    await save(
      'alpha.png',
      await sharp({ create: { width: 32, height: 16, channels: 4, background: '#abcdef80' } })
        .png()
        .toBuffer()
    );
    await expect(
      prepareAccountReferences(workspace, [{ path: 'alpha.png', role: 'reference' }], {
        ...limits,
        mime_types: ['image/jpeg'],
      })
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED' });
  });

  it('tries WebP when each PNG fits but their aggregate exceeds the catalog limit', async () => {
    const pixels = noise(256, 256, 4);
    for (let index = 3; index < pixels.length; index += 4) pixels[index] = 128;
    const source = await sharp(pixels, { raw: { width: 256, height: 256, channels: 4 } })
      .png()
      .toBuffer();
    await save('alpha-noise.png', source);
    const input = [
      { path: 'alpha-noise.png', role: 'first_frame' as const },
      { path: 'alpha-noise.png', role: 'last_frame' as const },
    ];
    const [png] = await prepareAccountReferences(workspace, input.slice(0, 1), limits);
    const pngBytes = Buffer.from(png.data, 'base64').byteLength;
    const result = await prepareAccountReferences(workspace, input, {
      ...limits,
      max_bytes: pngBytes,
      max_total_bytes: pngBytes + 100000,
    });
    expect(result.map(({ mime_type, role }) => ({ mime_type, role }))).toEqual([
      { mime_type: 'image/png', role: 'first_frame' },
      { mime_type: 'image/webp', role: 'last_frame' },
    ]);
    expect(
      result.reduce((total, reference) => total + Buffer.from(reference.data, 'base64').byteLength, 0)
    ).toBeLessThanOrEqual(pngBytes + 100000);
    for (const reference of result) {
      const { data, info } = await sharp(Buffer.from(reference.data, 'base64'))
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(data[info.channels - 1]).toBe(128);
    }
    expect(await fs.readFile(path.join(workspace, 'alpha-noise.png'))).toEqual(source);
  });

  it('revisits an earlier PNG when a later image has no smaller encoding that fits the remaining budget', async () => {
    const pixels = noise(256, 256, 4);
    for (let index = 3; index < pixels.length; index += 4) pixels[index] = 128;
    await save(
      'large.png',
      await sharp(pixels, { raw: { width: 256, height: 256, channels: 4 } })
        .png()
        .toBuffer()
    );
    await save(
      'small.png',
      await sharp({ create: { width: 64, height: 32, channels: 4, background: '#ff003380' } })
        .png()
        .toBuffer()
    );
    const input = [
      { path: 'large.png', role: 'first_frame' as const },
      { path: 'small.png', role: 'last_frame' as const },
    ];
    const [first] = await prepareAccountReferences(workspace, input.slice(0, 1), limits);
    const firstBytes = Buffer.from(first.data, 'base64').byteLength;
    const result = await prepareAccountReferences(workspace, input, { ...limits, max_total_bytes: firstBytes });
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ mime_type: 'image/webp', role: 'first_frame' });
    expect(result[1].role).toBe('last_frame');
    expect(
      result.reduce((total, reference) => total + Buffer.from(reference.data, 'base64').byteLength, 0)
    ).toBeLessThanOrEqual(firstBytes);
  });

  it('tries WebP for opaque images when the preferred JPEG batch exceeds the total bound', async () => {
    const source = await sharp(noise(256, 256), { raw: { width: 256, height: 256, channels: 3 } })
      .blur(2)
      .png()
      .toBuffer();
    await save('opaque.webp', source);
    const image = sharp(source).rotate().resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true });
    const jpeg = await image.clone().jpeg({ quality: 90 }).toBuffer();
    const webp = await image.clone().webp({ quality: 90 }).toBuffer();
    expect((await sharp(source).metadata()).hasAlpha).toBe(false);
    expect(webp.byteLength).toBeLessThan(jpeg.byteLength);
    const result = await prepareAccountReferences(
      workspace,
      [
        { path: 'opaque.webp', role: 'first_frame' },
        { path: 'opaque.webp', role: 'last_frame' },
      ],
      { ...limits, max_bytes: jpeg.byteLength, max_total_bytes: jpeg.byteLength + webp.byteLength }
    );
    expect(result.map(({ mime_type, role }) => ({ mime_type, role }))).toEqual([
      { mime_type: 'image/jpeg', role: 'first_frame' },
      { mime_type: 'image/webp', role: 'last_frame' },
    ]);
    expect(result.reduce((total, reference) => total + Buffer.from(reference.data, 'base64').byteLength, 0)).toBe(
      jpeg.byteLength + webp.byteLength
    );
    expect(await fs.readFile(path.join(workspace, 'opaque.webp'))).toEqual(source);
  });

  it('rejects excess counts before reading files and preserves an empty reference list', async () => {
    await expect(
      prepareAccountReferences(workspace, [{ path: 'missing', role: 'reference' }], { ...limits, max_count: 0 })
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED' });
    expect(
      await prepareAccountReferences(workspace, [], {
        max_count: 0,
        max_bytes: 0,
        max_total_bytes: 0,
        mime_types: [],
      })
    ).toEqual([]);
  });

  it('enforces exact per-image and aggregate encoded-image byte boundaries', async () => {
    // Isolate byte boundaries from the separately tested alternative encoders.
    const byteLimits = { max_count: 9, max_bytes: 4 * MIB, max_total_bytes: 24 * MIB, mime_types: ['image/jpeg'] };
    await save(
      'tiny.png',
      await sharp({ create: { width: 32, height: 16, channels: 3, background: '#884422' } })
        .png()
        .toBuffer()
    );
    const input = [{ path: 'tiny.png', role: 'reference' as const }];
    const [first] = await prepareAccountReferences(workspace, input, byteLimits);
    const bytes = Buffer.from(first.data, 'base64').byteLength;
    expect(
      await prepareAccountReferences(workspace, [...input, ...input], {
        ...byteLimits,
        max_count: 2,
        max_bytes: bytes,
        max_total_bytes: bytes * 2,
      })
    ).toEqual([first, first]);
    await expect(
      prepareAccountReferences(workspace, input, { ...byteLimits, max_bytes: bytes - 1 })
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_TOO_LARGE' });
    await expect(
      prepareAccountReferences(workspace, [...input, ...input], { ...byteLimits, max_total_bytes: bytes * 2 - 1 })
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_TOO_LARGE' });
  });

  it('applies the local 4 MiB bound even when the catalog allows larger output', async () => {
    const source = await sharp(noise(2048, 2048, 4), { raw: { width: 2048, height: 2048, channels: 4 } })
      .png()
      .toBuffer();
    expect(source.byteLength).toBeGreaterThan(4 * MIB);
    await save('large-alpha.png', source);
    await expect(
      prepareAccountReferences(workspace, [{ path: 'large-alpha.png', role: 'reference' }], {
        ...limits,
        max_bytes: 32 * MIB,
        max_total_bytes: 32 * MIB,
        mime_types: ['image/png'],
      })
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_TOO_LARGE' });
  });

  it('never substitutes an unsupported MIME when a permitted PNG is too large', async () => {
    const source = await sharp(noise(128, 128, 4), { raw: { width: 128, height: 128, channels: 4 } })
      .png()
      .toBuffer();
    await save('alpha.png', source);
    await expect(
      prepareAccountReferences(workspace, [{ path: 'alpha.png', role: 'reference' }], {
        ...limits,
        max_bytes: 1000,
        mime_types: ['image/png'],
      })
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_TOO_LARGE' });
    await expect(
      prepareAccountReferences(workspace, [{ path: 'alpha.png', role: 'reference' }], {
        ...limits,
        mime_types: ['image/gif'],
      })
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED' });
  });

  it('rejects malformed runtime limits and roles with a stable code', async () => {
    for (const change of [
      { max_count: -1 },
      { max_count: 1.5 },
      { max_bytes: Number.NaN },
      { max_total_bytes: Number.POSITIVE_INFINITY },
      { max_bytes: -1 },
      { mime_types: null },
      { mime_types: [42] },
    ]) {
      await expect(
        prepareAccountReferences(workspace, [], { ...limits, ...change } as typeof limits)
      ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_INPUT_INVALID' });
    }
    await expect(
      prepareAccountReferences(workspace, [{ path: 'private-sentinel', role: 'unknown' as 'reference' }], limits)
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_INPUT_INVALID' });
  });

  it('rejects traversal, outside absolute files and directory junction escapes', async () => {
    const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#123456' } })
      .png()
      .toBuffer();
    const privateDirectory = path.join(directory, 'private-sentinel');
    await fs.mkdir(privateDirectory);
    const outside = path.join(privateDirectory, 'photo.png');
    await fs.writeFile(outside, image);
    await save('inside.png', image);
    await fs.mkdir(path.join(workspace, 'nested'));
    await fs.symlink(privateDirectory, path.join(workspace, 'linked'), 'junction');
    for (const filename of [
      outside,
      '../private-sentinel/photo.png',
      'nested/../inside.png',
      'nested\\..\\inside.png',
      'linked/photo.png',
    ]) {
      await expect(
        prepareAccountReferences(workspace, [{ path: filename, role: 'reference' }], limits).then(() => undefined)
      ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_OUTSIDE_WORKSPACE' });
    }
  });

  it('accepts a real workspace reached through a directory alias', async () => {
    await save(
      'inside.png',
      await sharp({ create: { width: 16, height: 16, channels: 3, background: '#123456' } })
        .png()
        .toBuffer()
    );
    const alias = path.join(directory, 'workspace-alias');
    await fs.symlink(workspace, alias, 'junction');
    const result = await prepareAccountReferences(
      alias,
      [{ path: path.join(alias, 'inside.png'), role: 'reference' }],
      limits
    );
    expect(result).toHaveLength(1);
  });

  it('rejects URLs, device paths and malformed inputs without leaking filesystem errors', async () => {
    for (const filename of [
      'https://private-sentinel.example/photo.png',
      'file:///private-sentinel/photo.png',
      'data:image/png;base64,c2VjcmV0',
      '\\\\private-sentinel\\photo.png',
      '//private-sentinel/photo.png',
      '\\\\?\\C:\\private-sentinel.png',
      'C:private-sentinel.png',
      'inside.png:private-sentinel',
      'private-sentinel\0.png',
      '',
      'missing-private-sentinel.png',
      '.',
    ]) {
      const error = await prepareAccountReferences(workspace, [{ path: filename, role: 'reference' }], limits).catch(
        (caught: unknown) => caught
      );
      expect(error).toMatchObject({ code: 'CLOUD_MEDIA_INPUT_INVALID', message: 'CLOUD_MEDIA_INPUT_INVALID' });
      expect(JSON.stringify(error)).not.toContain('private-sentinel');
      expect(String(error)).not.toContain(workspace);
    }
    await expect(
      prepareAccountReferences(
        path.join(directory, 'missing-private-sentinel'),
        [{ path: 'photo', role: 'reference' }],
        limits
      )
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_INPUT_INVALID', message: 'CLOUD_MEDIA_INPUT_INVALID' });
  });

  it('bounds raw-file reads separately from the compressed transport limit', async () => {
    const filename = await save('raw-too-large.png', Buffer.alloc(0));
    await fs.truncate(filename, 64 * MIB + 1);
    await expect(
      prepareAccountReferences(workspace, [{ path: filename, role: 'reference' }], limits)
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_TOO_LARGE' });
  });

  it('bounds decompression pixels before decoding a high-compression image', async () => {
    const source = await sharp({ create: { width: 8100, height: 8000, channels: 3, background: '#010203' } })
      .png()
      .toBuffer();
    expect(source.byteLength).toBeLessThan(MIB);
    await save('decompression.png', source);
    await expect(
      prepareAccountReferences(workspace, [{ path: 'decompression.png', role: 'reference' }], limits).then(
        () => undefined
      )
    ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_TOO_LARGE' });
  });

  it('rejects invalid or truncated encoded images with a sanitized stable error', async () => {
    const source = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#cc7744' } })
      .jpeg()
      .toBuffer();
    for (const [name, bytes] of [
      ['invalid-private-sentinel.jpg', Buffer.from('private-sentinel is not an image')],
      ['truncated-private-sentinel.jpg', source.subarray(0, 120)],
      ['empty-private-sentinel.png', Buffer.alloc(0)],
    ] as const) {
      await save(name, bytes);
      const error = await prepareAccountReferences(workspace, [{ path: name, role: 'reference' }], limits).catch(
        (caught: unknown) => caught
      );
      expect(error).toMatchObject({ code: 'CLOUD_MEDIA_INPUT_INVALID', message: 'CLOUD_MEDIA_INPUT_INVALID' });
      expect(String(error)).not.toContain('private-sentinel');
      expect(JSON.stringify(error)).not.toContain('private-sentinel');
    }
  });

  it('rejects vector and animated media rather than silently extracting a still frame', async () => {
    await save('vector.svg', Buffer.from('<svg width="16" height="16" xmlns="http://www.w3.org/2000/svg"/>'));
    const frames = Buffer.alloc(16 * 32 * 4, 128);
    frames.fill(255, 0, 16 * 16 * 4);
    const animation = await sharp(frames, {
      raw: { width: 16, height: 32, channels: 4, pageHeight: 16 },
    })
      .webp({ loop: 0, delay: [100, 100] })
      .toBuffer();
    expect(await sharp(animation, { animated: true }).metadata()).toMatchObject({ pages: 2 });
    await save('animation.webp', animation);
    for (const filename of ['vector.svg', 'animation.webp']) {
      await expect(
        prepareAccountReferences(workspace, [{ path: filename, role: 'reference' }], limits).then(() => undefined)
      ).rejects.toMatchObject({ code: 'CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED' });
    }
  });
});
