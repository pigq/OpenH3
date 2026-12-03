import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importLegacyH3, startLegacyH3Runtime } from '@/process/services/media/comfy/discovery/legacyH3';
import embedded from '@/process/services/runtime/h3EmbeddedWorkflows.json';
import { matlowaiCompleteOfflineBundle } from '@/process/services/runtime/h3OfflineBundle';
import type { H3PortableInstallStatus } from '@/process/services/runtime/H3PortableInstaller';
import { prepareLegacyH3PortableRuntime } from '@/process/services/media/comfy/planning/legacyInstallPlan';
import { H3_PORTABLE_INSTALL_EVIDENCE } from '@/process/services/media/comfy/planning/legacyInstallPlan';
import type { ComfyInstallPlan } from '@/common/chat/document/creation/comfy';

let root: string;
let install: H3PortableInstallStatus;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-legacy-'));
  install = {
    bundleRoot: root,
    runtimeRoot: path.join(root, 'runtime', 'portable'),
    modelsDirectory: path.join(root, 'models'),
    runtimePresent: true,
    bundleVerified: true,
    missingAssets: [],
    missingCustomNodes: [],
  };
  for (const [relative, content] of Object.entries(embedded)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(content, 'base64'));
  }
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
describe('legacy H3 discovery', () => {
  function portablePlan(): ComfyInstallPlan {
    const bundle = path.join(root, 'selected', 'h3-bundle');
    const status = {
      ...install,
      bundleRoot: bundle,
      runtimeRoot: path.join(bundle, 'runtime', 'ComfyUI_windows_portable'),
      modelsDirectory: path.join(bundle, 'models'),
    };
    fs.cpSync(path.join(root, 'workflows'), path.join(bundle, 'workflows'), { recursive: true });
    const { state: _state, validation: _validation, ...profile } = importLegacyH3(status, 'http://127.0.0.1:8188')[0];
    return {
      ...profile,
      targetRoot: bundle,
      evidence: [H3_PORTABLE_INSTALL_EVIDENCE],
      commands: [],
      workflow: JSON.parse(fs.readFileSync(profile.workflowPath, 'utf8')),
      repair: false,
      reason: 'test',
      downloadBytes: 0,
      requiredBytes: 0,
      smokeInput: { prompt: 'test' },
    };
  }
  function portableOptions() {
    return {
      baseUrl: 'http://127.0.0.1:8188',
      busy: vi.fn(() => false),
      setup: {
        busy: vi.fn(() => false),
        start: vi.fn(),
        wait: vi.fn(async () => undefined),
        pause: vi.fn(async () => ({ phase: 'paused' as const })),
        status: vi.fn(() => ({ phase: 'installed' as const })),
      },
      readiness: vi.fn(() => 'needs-download' as const),
      activate: vi.fn(),
    };
  }
  it('installs and activates the approved selected portable directory before validation', async () => {
    const plan = portablePlan(),
      options = portableOptions();
    await prepareLegacyH3PortableRuntime(plan, new AbortController().signal, undefined, options);
    expect(options.setup.start).toHaveBeenCalledExactlyOnceWith(plan.targetRoot, true);
    expect(options.activate).toHaveBeenCalledExactlyOnceWith(plan.targetRoot);
    expect(options.setup.wait.mock.invocationCallOrder[0]).toBeLessThan(options.activate.mock.invocationCallOrder[0]);
  });
  it.each(['busy', 'failed', 'cancelled'] as const)(
    'does not activate a selected bundle when %s',
    async (condition) => {
      const plan = portablePlan(),
        options = portableOptions(),
        controller = new AbortController();
      if (condition === 'busy') options.busy.mockReturnValue(true);
      if (condition === 'failed')
        options.setup.wait.mockImplementation(async () => {
          throw new Error('test failure');
        });
      if (condition === 'cancelled') controller.abort();
      await expect(prepareLegacyH3PortableRuntime(plan, controller.signal, undefined, options)).rejects.toThrow();
      expect(options.activate).not.toHaveBeenCalled();
      if (condition !== 'failed') expect(options.setup.start).not.toHaveBeenCalled();
    }
  );
  it.each(['root', 'python', 'baseUrl', 'launchArgs', 'component', 'node', 'command'] as const)(
    'rejects a portable plan with altered %s',
    async (field) => {
      const plan = portablePlan(),
        options = portableOptions();
      if (field === 'component') plan.components[0].path = path.join(root, 'outside.safetensors');
      else if (field === 'node') plan.nodes[0].version = 'other';
      else if (field === 'command')
        plan.commands = [
          {
            stage: 'prepare',
            executable: plan.environment.python,
            args: ['-c', 'print(1)'],
            cwd: plan.environment.root,
            label: 'unapproved',
          },
        ];
      else if (field === 'launchArgs') plan.environment.launchArgs = ['--cpu'];
      else plan.environment[field] += '-other';
      await expect(
        prepareLegacyH3PortableRuntime(plan, new AbortController().signal, undefined, options)
      ).rejects.toThrow('COMFY_H3_PORTABLE_PLAN_SCOPE_MISMATCH');
      expect(options.setup.start).not.toHaveBeenCalled();
      expect(options.activate).not.toHaveBeenCalled();
    }
  );
  it('reconstructs absent legacy workflow profiles from bundled templates without writing to the ComfyUI installation', () => {
    const original = importLegacyH3(install, 'http://127.0.0.1:8188');
    fs.rmSync(path.join(root, 'workflows'), { recursive: true });
    const workflows = path.join(root, 'application-workflow-cache');
    const profiles = importLegacyH3(install, 'http://127.0.0.1:8188', workflows);
    expect(profiles).toHaveLength(3);
    expect(
      profiles.every((profile) => profile.state === 'downloaded' && profile.workflowPath.startsWith(workflows))
    ).toBe(true);
    expect(fs.existsSync(path.join(root, 'workflows'))).toBe(false);
    expect(profiles.every((profile) => !original.some((saved) => saved.id === profile.id))).toBe(true);
  });
  it('starts matching legacy profiles with the existing portable acceleration launcher', async () => {
    const ensureStarted = vi.fn(async () => ({}));
    const profile = importLegacyH3(install, 'http://127.0.0.1:8188')[0];
    expect(
      await startLegacyH3Runtime(profile, { installStatus: () => install, ensureStarted }, profile.environment.baseUrl)
    ).toBe(true);
    expect(ensureStarted).toHaveBeenCalledExactlyOnceWith({ allowInstall: false });
  });
  it('permits only optional acceleration preparation for an authorized generation of the exact existing runtime', async () => {
    const ensureStarted = vi.fn(async () => ({}));
    const profile = importLegacyH3(install, 'http://127.0.0.1:8188')[0];
    await startLegacyH3Runtime(profile, { installStatus: () => install, ensureStarted }, profile.environment.baseUrl, {
      allowAccelerationInstall: true,
    });
    expect(ensureStarted).toHaveBeenCalledExactlyOnceWith({ allowInstall: false, allowAccelerationInstall: true });
  });
  it.each(['root', 'python', 'baseUrl', 'launchArgs', 'family'] as const)(
    'does not redirect a different %s selection to the legacy runtime',
    async (field) => {
      const ensureStarted = vi.fn(async () => ({}));
      const profile = importLegacyH3(install, 'http://127.0.0.1:8188')[0];
      if (field === 'family') profile.family = 'fasth3-omni';
      else if (field === 'launchArgs') profile.environment.launchArgs = ['--cpu'];
      else profile.environment[field] += '-other';
      expect(
        await startLegacyH3Runtime(profile, { installStatus: () => install, ensureStarted }, 'http://127.0.0.1:8188')
      ).toBe(false);
      expect(ensureStarted).not.toHaveBeenCalled();
    }
  );
  it('imports pinned per-task recipes as unverified and preserves every existing workflow', () => {
    const before = Object.keys(embedded).map((file) => ({
      file,
      content: fs.readFileSync(path.join(root, file)),
      mtime: fs.statSync(path.join(root, file)).mtimeMs,
    }));
    const profiles = importLegacyH3(install, 'http://127.0.0.1:8188');
    expect(profiles).toHaveLength(3);
    expect(new Set(profiles.map((profile) => profile.id)).size).toBe(3);
    const manifest = matlowaiCompleteOfflineBundle();
    for (const profile of profiles) {
      expect(profile.state).toBe('downloaded');
      expect(profile.capabilities).toContain('native-audio');
      expect(profile.validation).toMatchObject({ error: 'COMFY_LEGACY_REVALIDATION_REQUIRED' });
      expect(profile.validation?.promptId).toBeUndefined();
      expect(profile.environment.launchArgs).toContain(install.modelsDirectory);
      expect(profile.bindings.durationSeconds).toEqual([{ nodeId: '133', input: 'value' }]);
      const graph = JSON.parse(fs.readFileSync(profile.workflowPath, 'utf8'));
      for (const bindings of Object.values(profile.bindings))
        for (const binding of bindings) expect(graph[binding.nodeId].inputs).toHaveProperty(binding.input);
      for (const component of profile.components) {
        const pinned = manifest.files.find((file) => path.join(root, file.relativePath) === component.path);
        expect(component.sha256).toBe(pinned?.sha256);
        expect(component.version).not.toMatch(/^(latest|main)$/);
        expect(component.sourceUrls?.[0]).toContain('https://modelscope.cn/models/');
        if (component.role === 'video-vae') {
          expect(component.url).toMatch(
            /Kijai\/MiniMax-H3-experimental\/resolve\/[a-f0-9]{40}\/minimax_h3_video_vae_int8_convrot.safetensors$/
          );
          expect(component.url).not.toContain('/vae/minimax');
        }
      }
    }
    expect(profiles.find((profile) => profile.capabilities.includes('text-to-video'))?.bindings.image).toBeUndefined();
    expect(
      profiles
        .filter((profile) => profile.capabilities.includes('image-to-video'))
        .every((profile) => profile.bindings.image)
    ).toBe(true);
    for (const file of before) {
      expect(fs.readFileSync(path.join(root, file.file))).toEqual(file.content);
      expect(fs.statSync(path.join(root, file.file)).mtimeMs).toBe(file.mtime);
    }
  });
  it('does not report altered workflows or incomplete legacy files as verified', () => {
    const file = path.join(root, Object.keys(embedded)[0]);
    fs.appendFileSync(file, '\n');
    const profiles = importLegacyH3(install, 'http://127.0.0.1:8188');
    expect(profiles.find((profile) => profile.workflowPath === file)).toMatchObject({
      state: 'invalid',
      validation: { error: 'COMFY_WORKFLOW_HASH_MISMATCH' },
    });
    expect(importLegacyH3({ ...install, runtimePresent: false }, 'http://127.0.0.1:8188')).toEqual([]);
    expect(importLegacyH3({ ...install, missingAssets: ['model'] }, 'http://127.0.0.1:8188')).toEqual([]);
  });
});
