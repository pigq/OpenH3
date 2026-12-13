import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  provisionPaperBananaSkill,
  resolvePaperBananaResourcePath,
} from '@/process/services/skills/provisionPaperBananaSkill';

type Skill = { name: string; location: string; source: string; is_custom: boolean };

describe('PaperBanana provisioning', () => {
  let sandbox: string;
  let bundle: string;
  let data: string;
  let engine: string;
  let imported: string;
  let skills: Skill[];
  let request: ReturnType<typeof vi.fn>;

  async function write(relative: string, text: string, root = bundle): Promise<void> {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
  }
  const provision = async () => provisionPaperBananaSkill(request, bundle, data);

  beforeEach(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'openh3-paperbanana-'));
    bundle = path.join(sandbox, 'resources', 'paperbanana');
    data = path.join(sandbox, '用户数据');
    engine = path.join(data, 'paperbanana', 'engine');
    imported = path.join(data, 'skills', 'users', 'test', 'paperbanana');
    skills = [];
    await write('skill/bundle.json', JSON.stringify({ name: 'paperbanana', version: '1.0.0' }));
    await write(
      'skill/SKILL.md',
      '---\nname: paperbanana\ndescription: Paper figures\n---\nRead engine-location.json.'
    );
    await write('skill/run.py', 'print("version 1")\n');
    await write('requirements.txt', 'pillow>=10.4.0\n');
    await write('configs/model_config.template.yaml', 'api_keys: {}\n');
    request = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      if (method === 'GET' && endpoint === '/api/skills') return skills;
      if (method === 'GET' && endpoint === '/api/system/current-user') return { id: 'user_test' };
      if (method === 'GET' && endpoint === '/api/skills/paths') return { user_skills_dir: path.join(data, 'skills') };
      if (method === 'POST' && endpoint === '/api/skills/import') {
        await fs.rm(imported, { recursive: true, force: true });
        await fs.cp((body as { skill_path: string }).skill_path, imported, { recursive: true });
        skills = [
          { name: 'paperbanana', location: path.join(imported, 'SKILL.md'), source: 'custom', is_custom: true },
        ];
        return { skill_name: 'paperbanana', failed: [] };
      }
      throw new Error(`Unexpected request ${method} ${endpoint}`);
    });
  });

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  it('resolves development and packaged resources outside app.asar', () => {
    expect(resolvePaperBananaResourcePath({ isPackaged: false, appPath: sandbox })).toBe(
      path.join(sandbox, 'resources', 'skills', 'paperbanana')
    );
    expect(resolvePaperBananaResourcePath({ isPackaged: true, appPath: path.join(sandbox, 'app.asar') })).toBe(
      path.join(sandbox, 'skills', 'paperbanana')
    );
    expect(() => resolvePaperBananaResourcePath({ isPackaged: false, appPath: null })).toThrow('resource root');
  });

  it('imports instructions with absolute engine paths and creates writable config', async () => {
    expect(await provision()).toBe('imported');
    expect(await fs.readFile(path.join(engine, 'configs/model_config.yaml'), 'utf8')).toBe('api_keys: {}\n');
    expect(JSON.parse(await fs.readFile(path.join(imported, 'engine-location.json'), 'utf8'))).toEqual({
      engine,
      venv: path.join(data, 'paperbanana', 'venv'),
      config: path.join(engine, 'configs/model_config.yaml'),
    });
    expect((await fs.readdir(imported)).toSorted()).toEqual(['SKILL.md', 'engine-location.json']);
    expect(await fs.readdir(path.dirname(engine))).toEqual(['.stamp.json', 'engine']);
  });

  it('skips unchanged bundles even after downloads, runs and Python bytecode creation', async () => {
    await provision();
    await write('data/PaperBananaBench/ref.json', '[1]', engine);
    await write('results/run.json', '{}', engine);
    await write('utils/__pycache__/config.cpython-312.pyc', 'bytecode', engine);
    await write('configs/model_config.yaml', 'private user value', engine);
    request.mockClear();
    expect(await provision()).toBe('current');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('preserves config created by the user before the first provisioning', async () => {
    await write('configs/model_config.yaml', 'private user value', engine);
    expect(await provision()).toBe('imported');
    expect(await fs.readFile(path.join(engine, 'configs/model_config.yaml'), 'utf8')).toBe('private user value');
  });

  it('recovers the previous engine when startup interrupted its replacement', async () => {
    await provision();
    await write('configs/model_config.yaml', 'private user value', engine);
    const transaction = path.join(data, 'paperbanana', '.provision-24933dfb-fb17-43e4-af02-ee6ff9eae857');
    await fs.mkdir(transaction);
    await fs.rename(engine, path.join(transaction, 'previous-engine'));
    expect(await provision()).toBe('current');
    expect(await fs.readFile(path.join(engine, 'configs/model_config.yaml'), 'utf8')).toBe('private user value');
    await expect(fs.access(transaction)).rejects.toThrow();
  });

  it('leaves unrelated data alone during recovery', async () => {
    await write('paperbanana/.provision-notes/user.txt', 'keep', data);
    await provision();
    expect(await fs.readFile(path.join(data, 'paperbanana/.provision-notes/user.txt'), 'utf8')).toBe('keep');
  });

  it('does not copy development downloads, results or bytecode from the bundle', async () => {
    await write('data/ref.json', 'local data');
    await write('results/private.png', 'private');
    await write('skill/__pycache__/run.pyc', 'bytecode');
    await provision();
    for (const relative of ['data', 'results', 'skill/__pycache__']) {
      await expect(fs.access(path.join(engine, relative))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('rejects credentials accidentally included in the resource bundle', async () => {
    await write('configs/model_config.yaml', 'private');
    await expect(provision()).rejects.toThrow('must not include user credentials');
    expect(request).not.toHaveBeenCalled();
  });

  it('updates code and imported instructions, preserving user config, data, results and venv', async () => {
    await provision();
    await write('configs/model_config.yaml', 'private user value', engine);
    await write('data/ref.json', 'references', engine);
    await write('results/old.png', 'image', engine);
    await write('paperbanana/venv/marker', 'venv', data);
    await write('skill/run.py', 'print("version 2")\n');
    await write('skill/SKILL.md', '---\nname: paperbanana\ndescription: Updated\n---');
    expect(await provision()).toBe('updated');
    for (const [file, value] of [
      ['configs/model_config.yaml', 'private user value'],
      ['data/ref.json', 'references'],
      ['results/old.png', 'image'],
    ]) {
      expect(await fs.readFile(path.join(engine, file), 'utf8')).toBe(value);
    }
    expect(await fs.readFile(path.join(engine, 'skill/run.py'), 'utf8')).toContain('version 2');
    expect(await fs.readFile(path.join(imported, 'SKILL.md'), 'utf8')).toContain('Updated');
    expect(await fs.readFile(path.join(data, 'paperbanana/venv/marker'), 'utf8')).toBe('venv');
  });

  it('restores old engine and instruction contents if an import fails after copying', async () => {
    await provision();
    const oldStamp = await fs.readFile(path.join(data, 'paperbanana/.stamp.json'), 'utf8');
    const oldInstructions = await fs.readFile(path.join(imported, 'SKILL.md'), 'utf8');
    await write('configs/model_config.yaml', 'private', engine);
    await write('skill/run.py', 'new code');
    await write('skill/SKILL.md', 'new instructions');
    const previous = request.getMockImplementation();
    request.mockImplementation(async (...args: unknown[]) => {
      const result = await previous?.(...args);
      if (args[0] === 'POST') throw new Error('import disconnected');
      return result;
    });
    await expect(provision()).rejects.toThrow('import disconnected');
    expect(await fs.readFile(path.join(engine, 'skill/run.py'), 'utf8')).toContain('version 1');
    expect(await fs.readFile(path.join(engine, 'configs/model_config.yaml'), 'utf8')).toBe('private');
    expect(await fs.readFile(path.join(imported, 'SKILL.md'), 'utf8')).toBe(oldInstructions);
    expect(await fs.readFile(path.join(data, 'paperbanana/.stamp.json'), 'utf8')).toBe(oldStamp);
    request.mockImplementation(previous!);
    expect(await provision()).toBe('updated');
  });

  it.each(['skill/run.py', 'skill/SKILL.md'])(
    'retains a backup when resynchronizing a modified engine %s',
    async (file) => {
      await provision();
      await write(file, 'manually edited', engine);
      expect(await provision()).toBe('updated');
      const retained = (await fs.readdir(path.dirname(engine))).find((name) => name.startsWith('engine.replaced-'));
      expect(retained).toBeDefined();
      expect(await fs.readFile(path.join(path.dirname(engine), retained!, file), 'utf8')).toBe('manually edited');
      expect(await fs.readFile(path.join(engine, file), 'utf8')).not.toBe('manually edited');
      expect(await provision()).toBe('current');
    }
  );

  it('preserves manual imported instruction edits', async () => {
    await provision();
    await write('SKILL.md', 'custom instructions', imported);
    expect(await provision()).toBe('preserved');
  });

  it('preserves an unindexed same-name directory before Core can overwrite it', async () => {
    await write('notes.txt', 'keep', imported);
    expect(await provision()).toBe('preserved');
    expect(await fs.readFile(path.join(imported, 'notes.txt'), 'utf8')).toBe('keep');
    expect(request).not.toHaveBeenCalledWith('POST', '/api/skills/import', expect.anything());
  });

  it('preserves a same-name user skill without bundle ownership', async () => {
    skills = [
      { name: 'paperbanana', location: path.join(sandbox, 'manual/SKILL.md'), source: 'custom', is_custom: true },
    ];
    expect(await provision()).toBe('preserved');
    expect(request).not.toHaveBeenCalledWith('POST', '/api/skills/import', expect.anything());
  });

  it('rejects a bundle with symlinks before importing', async () => {
    const outside = path.join(sandbox, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(bundle, 'linked'), 'junction');
    await expect(provision()).rejects.toThrow('symbolic links');
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects invalid imported metadata and does not write a success stamp', async () => {
    const previous = request.getMockImplementation();
    request.mockImplementation(async (...args: unknown[]) => {
      const result = await previous?.(...args);
      if (args[0] === 'POST') skills[0].is_custom = false;
      return result;
    });
    await expect(provision()).rejects.toThrow('could not be verified');
    await expect(fs.access(path.join(data, 'paperbanana/.stamp.json'))).rejects.toThrow();
  });

  it('retries a first import when Core copied the files before losing its response', async () => {
    const previous = request.getMockImplementation();
    request.mockImplementation(async (...args: unknown[]) => {
      const result = await previous?.(...args);
      if (args[0] === 'POST') throw new Error('response lost');
      return result;
    });
    await expect(provision()).rejects.toThrow('response lost');
    request.mockImplementation(previous!);
    expect(await provision()).toBe('updated');
    expect(await provision()).toBe('current');
    await expect(fs.access(path.join(data, 'paperbanana/.pending.json'))).rejects.toThrow();
  });
});
