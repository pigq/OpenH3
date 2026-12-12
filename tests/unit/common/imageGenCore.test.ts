/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  promises,
} from 'node:fs';
import { join, resolve as pathResolve } from 'node:path';
import { tmpdir } from 'node:os';
import { processImageUri, saveGeneratedImage, executeImageGeneration } from '@/common/chat/imageGenCore';
import { ClientFactory, type RotatingClient } from '@/common/api/ClientFactory';
import { generatedImagePaths, generatedImageToolResult } from '@/common/chat/document/creation/toolResults';

let cleanupDirs: string[] = [];

function createWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aionui-image-gen-test-'));
  cleanupDirs.push(dir);
  return dir;
}

function createImageFile(dir: string, name: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, PNG_1x1);
  return filePath;
}

function createNonImageFile(dir: string, name: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, 'hello world');
  return filePath;
}

afterEach(() => {
  for (const d of cleanupDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
  cleanupDirs = [];
});

// Minimal valid 1×1 PNG
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

const DATA_URL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

it('persists immutable official provenance beside each cloud result without credentials', async () => {
  const ws = createWorkspace();
  const templateSnapshot = {
    templateId: 'official:cloud',
    templateRevision: 1,
    releaseSequence: 1,
    locale: 'en-US',
    title: 'Title',
    prompt: 'Original prompt',
    parameters: { width: 1024 },
    requiresReference: false,
  };
  const metadata = { prompt: 'User edited prompt', providerId: 'provider-1', model: 'image-model', templateSnapshot };
  const file = await saveGeneratedImage(DATA_URL_PNG, ws, metadata);
  templateSnapshot.prompt = 'withdrawn';
  const saved = JSON.parse(readFileSync(`${file}.generation.json`, 'utf8'));
  expect(saved).toMatchObject({
    status: 'succeeded',
    prompt: 'User edited prompt',
    templateSnapshot: { prompt: 'Original prompt', templateRevision: 1 },
  });
  expect(saved.api_key).toBeUndefined();
  expect(saved.providerId).toBe('provider-1');
});
it('cleans an uncommitted provenance temp file without deleting the generated image when commit fails', async () => {
  const ws = createWorkspace();
  const rename = vi.spyOn(promises, 'rename').mockRejectedValueOnce(new Error('commit failed'));
  try {
    await expect(
      saveGeneratedImage(DATA_URL_PNG, ws, {
        prompt: 'Actual prompt',
        providerId: 'provider',
        model: 'model',
        templateSnapshot: {
          templateId: 'official:test',
          templateRevision: 1,
          releaseSequence: 1,
          locale: 'en-US',
          title: 'Title',
          prompt: 'Template prompt',
          parameters: {},
          requiresReference: false,
        },
      })
    ).rejects.toThrow('commit failed');
    const files = readdirSync(ws);
    expect(files.some((name) => name.endsWith('.png'))).toBe(true);
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);
    expect(files.some((name) => name.endsWith('.generation.json'))).toBe(false);
  } finally {
    rename.mockRestore();
  }
});

describe('processImageUri', () => {
  it('should return image_url for an HTTP URL without filesystem access', async () => {
    const result = await processImageUri('https://example.com/photo.png', '/nonexistent');

    expect(result).toEqual({
      type: 'image_url',
      image_url: { url: 'https://example.com/photo.png', detail: 'auto' },
    });
  });

  it('should resolve a relative path within the workspace', async () => {
    const ws = createWorkspace();
    const imgPath = createImageFile(ws, 'test.png');

    const result = await processImageUri('test.png', ws);

    expect(result).toBeDefined();
    expect(result!.type).toBe('image_url');
    expect(result!.image_url.url).toContain('base64');
  });

  it('should resolve a path with @ prefix within the workspace', async () => {
    const ws = createWorkspace();
    createImageFile(ws, 'test.png');

    const result = await processImageUri('@test.png', ws);

    expect(result).toBeDefined();
    expect(result!.type).toBe('image_url');
  });

  it('should block path traversal via ../ from escaping the workspace', async () => {
    const ws = createWorkspace();

    await expect(processImageUri('../../../etc/passwd', ws)).rejects.toThrow('Path traversal blocked');
  });

  it('should block path traversal for ".." (parent without trailing path)', async () => {
    const ws = createWorkspace();
    // ".." triggers relative !== '..' short-circuit branch in isWithin
    await expect(processImageUri('..', ws)).rejects.toThrow('Path traversal blocked');
  });

  it('should block absolute path outside the workspace', async () => {
    const ws = createWorkspace();

    await expect(processImageUri('/etc/passwd', ws)).rejects.toThrow('Path traversal blocked');
  });

  it('should allow an absolute path that is inside the workspace', async () => {
    const ws = createWorkspace();
    const imgPath = createImageFile(ws, 'test.png');

    const result = await processImageUri(imgPath, ws);

    expect(result).toBeDefined();
    expect(result!.type).toBe('image_url');
  });

  it('should reject a non-image file even when within the workspace', async () => {
    const ws = createWorkspace();
    createNonImageFile(ws, 'notes.txt');

    await expect(processImageUri('notes.txt', ws)).rejects.toThrow('not a supported image type');
  });

  it('should resolve a "." path to the workspace directory itself', async () => {
    const ws = createWorkspace();
    // "." resolves to workspace dir — isWithin returns true via relative === '' branch
    await expect(processImageUri('.', ws)).rejects.toThrow('not a supported image type');
  });

  it('should resolve a path with dot segments within the workspace', async () => {
    const ws = createWorkspace();
    const subDir = join(ws, 'subdir');
    mkdirSync(subDir);
    createImageFile(subDir, 'image.png');

    const result = await processImageUri('subdir/../subdir/image.png', ws);

    expect(result).toBeDefined();
    expect(result!.type).toBe('image_url');
  });

  it('should reject a missing file within the workspace', async () => {
    const ws = createWorkspace();

    await expect(processImageUri('nonexistent.png', ws)).rejects.toThrow('Image file not found');
  });

  it('should block a symlink inside the workspace that points outside', async () => {
    const ws = createWorkspace();
    // Secret image lives outside the workspace; a symlink inside the workspace
    // points to it. The lexical containment check passes for the link path, but
    // realpath must reveal the escape and block the read.
    const outsideDir = createWorkspace();
    const secretImg = createImageFile(outsideDir, 'secret.png');
    symlinkSync(secretImg, join(ws, 'linked.png'));

    await expect(processImageUri('linked.png', ws)).rejects.toThrow('Path traversal blocked');
  });

  it('should block a symlinked directory inside the workspace that points outside', async () => {
    const ws = createWorkspace();
    const outsideDir = createWorkspace();
    createImageFile(outsideDir, 'secret.png');
    symlinkSync(outsideDir, join(ws, 'linked-dir'), 'dir');

    await expect(processImageUri('linked-dir/secret.png', ws)).rejects.toThrow('Path traversal blocked');
  });

  it('should allow a symlink inside the workspace that stays inside', async () => {
    const ws = createWorkspace();
    const imgPath = createImageFile(ws, 'real.png');
    symlinkSync(imgPath, join(ws, 'alias.png'));

    const result = await processImageUri('alias.png', ws);

    expect(result).toBeDefined();
    expect(result!.type).toBe('image_url');
  });
});

describe('saveGeneratedImage', () => {
  it('should save an image to the workspace directory', async () => {
    const ws = createWorkspace();

    const filePath = await saveGeneratedImage(DATA_URL_PNG, ws);

    expect(filePath.startsWith(ws)).toBe(true);
    expect(filePath).toMatch(/img-\d+\.png$/);
  });

  it('should resolve a workspace directory with trailing dot segments', async () => {
    const ws = createWorkspace();
    const subDir = join(ws, 'sub');
    mkdirSync(subDir);
    const trickyDir = join(ws, 'sub', '..', 'sub', '.');

    const filePath = await saveGeneratedImage(DATA_URL_PNG, trickyDir);

    expect(filePath.startsWith(pathResolve(ws))).toBe(true);
  });

  it('should reject data that is base64-shaped but not an image', async () => {
    const ws = createWorkspace();

    await expect(saveGeneratedImage('data:image/png;base64,bm90LWltYWdl', ws)).rejects.toThrow(
      'recognized image format'
    );
  });
});

describe('executeImageGeneration', () => {
  it('keeps a generated file discoverable after saving a long Chinese response and reopening compact history', async () => {
    const workspace = createWorkspace();
    const prose = '图片说明'.repeat(6000);
    const client = {
      createChatCompletion: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: prose,
              images: [{ type: 'image_url', image_url: { url: DATA_URL_PNG } }],
            },
          },
        ],
      }),
    };
    const createClient = vi
      .spyOn(ClientFactory, 'createRotatingClient')
      .mockResolvedValue(client as unknown as RotatingClient);
    try {
      const result = await executeImageGeneration(
        { prompt: 'A cat' },
        {
          id: 'byok',
          name: 'BYOK',
          platform: 'openai',
          base_url: 'https://unused.invalid',
          api_key: 'test-only',
          use_model: 'multimodal-image',
        },
        workspace
      );
      expect(result.success).toBe(true);
      expect(readFileSync(result.imagePath!)).toEqual(PNG_1x1);
      expect(result.text).toContain(prose);
      // The native MCP manager joins the actual response text blocks before persistence.
      const output = generatedImageToolResult(result.imagePath!, result.text)
        .content.map((block) => block.text)
        .join('\n');
      expect(Buffer.byteLength(JSON.stringify({ output }))).toBeGreaterThan(64 * 1024);
      const persisted = JSON.parse(
        JSON.stringify({ name: 'mcpToolCall', args: { tool: 'openh3_image_generation' }, status: 'completed', output })
      );
      persisted.output = [...persisted.output].slice(0, 4096).join('') + '\n...[truncated]';
      expect(generatedImagePaths([{ type: 'tool_call', content: persisted }])).toEqual([result.imagePath]);
    } finally {
      createClient.mockRestore();
    }
  });
  it('should return error for a non-existent workspace directory', async () => {
    const result = await executeImageGeneration(
      { prompt: 'a cat' },
      { id: 'test', name: 'test', platform: 'openai', base_url: '', api_key: 'sk-test', use_model: 'dall-e-3' },
      '/nonexistent/workspace'
    );

    expect(result.success).toBe(false);
    expect(result.text).toContain('not found');
  });

  it('should return error when workspace path is a file, not a directory', async () => {
    const ws = createWorkspace();
    const filePath = createImageFile(ws, 'not-a-dir.png');

    const result = await executeImageGeneration(
      { prompt: 'a cat' },
      { id: 'test', name: 'test', platform: 'openai', base_url: '', api_key: 'sk-test', use_model: 'dall-e-3' },
      filePath
    );

    expect(result.success).toBe(false);
    expect(result.text).toContain('not a directory');
  });
});
