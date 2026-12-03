import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  matlowaiCompleteOfflineBundle,
  MATLOWAI_CUSTOM_NODE_ARCHIVES,
  MATLOWAI_RUNTIME_DEPENDENCIES,
} from '@/process/services/runtime/h3OfflineBundle';
import {
  H3_MATLOWAI_COMFY_INT8_5080_PROFILE,
  H3_MATLOWAI_COMFY_MODEL_MANIFEST,
} from '@/process/services/runtime/h3Profiles';
import type { H3PortableInstallStatus } from '@/process/services/runtime/H3PortableInstaller';
import type { H3RuntimeStartOptions } from '@/process/services/runtime/H3RuntimeManager';
import type { ComfyProfile } from '@/common/chat/document/creation/comfy';
import embeddedWorkflows from '@/process/services/runtime/h3EmbeddedWorkflows.json';
import { buildH3DownloadPlan } from '@/process/services/runtime/h3DownloadPlan';

/** Preserve the portable launcher's acceleration setup for the exact selected runtime. */
export async function startLegacyH3Runtime(
  profile: ComfyProfile,
  runtime: {
    installStatus: () => H3PortableInstallStatus;
    ensureStarted: (options?: H3RuntimeStartOptions) => Promise<unknown>;
  },
  baseUrl: string,
  options: Pick<H3RuntimeStartOptions, 'allowAccelerationInstall' | 'signal'> = {}
): Promise<boolean> {
  if (profile.family !== 'h3' || profile.environment.baseUrl !== baseUrl) return false;
  const install = runtime.installStatus();
  const canonical = (value: string) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (
    canonical(profile.environment.root) !== canonical(path.join(install.runtimeRoot, 'ComfyUI')) ||
    canonical(profile.environment.python) !==
      canonical(path.join(install.runtimeRoot, 'python_embeded', 'python.exe')) ||
    JSON.stringify(profile.environment.launchArgs) !==
      JSON.stringify([
        '--windows-standalone-build',
        '--disable-auto-launch',
        '--models-directory',
        install.modelsDirectory,
      ])
  )
    return false;
  await runtime.ensureStarted({
    allowInstall: false,
    ...(options.allowAccelerationInstall ? { allowAccelerationInstall: true } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return true;
}

/** Import existing local files as unverified profiles, preserving weights, workflows and historical jobs. */
export function importLegacyH3(
  install: H3PortableInstallStatus,
  baseUrl: string,
  workflowDirectory?: string
): ComfyProfile[] {
  if (!install.runtimePresent || install.missingAssets.length) return [];
  const manifest = matlowaiCompleteOfflineBundle();
  const download = buildH3DownloadPlan();
  const components: ComfyProfile['components'] = manifest.files
    .filter((file) => file.relativePath.startsWith('models/'))
    .map((file) => {
      const dependency = MATLOWAI_RUNTIME_DEPENDENCIES.find((entry) => entry.relativePath === file.relativePath);
      const name = path.basename(file.relativePath),
        role = name.includes('qwen')
          ? 'encoder'
          : name.includes('audio_vae')
            ? 'audio-vae'
            : name.includes('video_vae')
              ? 'video-vae'
              : 'diffusion';
      const precision = role === 'encoder' ? 'NVFP4-AWQ' : role === 'audio-vae' ? 'FP32' : 'INT8-ConvRot';
      const source = download.files.find((item) => item.relativePath === file.relativePath);
      const url = source?.url ?? H3_MATLOWAI_COMFY_MODEL_MANIFEST.url;
      return {
        role,
        name,
        path: path.join(install.bundleRoot, file.relativePath),
        version: dependency?.revision ?? manifest.modelRevision,
        precision,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        url,
        sourceUrls: source?.urls,
      };
    });
  const candidates = [
    {
      suffix: 't2v',
      filename: '01_reference_4step_sla_lowvram.api.json',
      capabilities: ['text-to-video', 'native-audio'],
    },
    {
      suffix: 'i2v',
      filename: '04_i2v_fl2v_4step_sla_lowvram.api.json',
      capabilities: ['image-to-video', 'native-audio'],
    },
    {
      suffix: 'reference',
      filename: '05_ref2va_4step_sla_lowvram.api.json',
      capabilities: ['image-to-video', 'reference-to-video', 'native-audio'],
    },
  ];
  return candidates.flatMap((candidate) => {
    const relative = `workflows/lowvram/${candidate.filename}`;
    const originalWorkflowPath = path.join(install.bundleRoot, relative);
    let workflowPath = originalWorkflowPath;
    if (!fs.existsSync(workflowPath)) {
      const encoded = (embeddedWorkflows as Record<string, string>)[relative];
      if (!workflowDirectory || !encoded) return [];
      workflowPath = path.join(workflowDirectory, candidate.filename);
      fs.mkdirSync(workflowDirectory, { recursive: true });
      if (!fs.existsSync(workflowPath)) fs.writeFileSync(workflowPath, Buffer.from(encoded, 'base64'), { flag: 'wx' });
    }
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(workflowPath)).digest('hex');
    const pinned = manifest.files.find((file) => file.relativePath.endsWith(candidate.filename));
    const bindings: ComfyProfile['bindings'] = {
      prompt: [{ nodeId: '1', input: 'value' }],
      durationSeconds: [{ nodeId: '133', input: 'value' }],
      seed: [{ nodeId: '129', input: 'noise_seed' }],
      megapixels: [{ nodeId: '115', input: 'megapixels' }],
    };
    if (candidate.suffix !== 't2v') bindings.image = [{ nodeId: '901', input: 'image' }];
    const id = `legacy-h3-${candidate.suffix}-${crypto.createHash('sha256').update(install.bundleRoot).digest('hex').slice(0, 12)}${workflowPath === originalWorkflowPath ? '' : '-recovered'}`;
    const profile: ComfyProfile = {
      id,
      family: 'h3',
      kind: 'video',
      name: `H3 INT8 / NVFP4 (${candidate.suffix})`,
      version: H3_MATLOWAI_COMFY_INT8_5080_PROFILE.modelRevision,
      quantization: 'INT8 diffusion + NVFP4-AWQ encoder + INT8 video VAE + FP32 audio VAE',
      capabilities: candidate.capabilities,
      state: actualHash === pinned?.sha256 ? 'downloaded' : 'invalid',
      environment: {
        root: path.join(install.runtimeRoot, 'ComfyUI'),
        python: path.join(install.runtimeRoot, 'python_embeded', 'python.exe'),
        baseUrl,
        launchArgs: [
          '--windows-standalone-build',
          '--disable-auto-launch',
          '--models-directory',
          install.modelsDirectory,
        ],
      },
      components,
      nodes: [
        { id: 'ComfyUI', version: 'v0.35.0' },
        ...MATLOWAI_CUSTOM_NODE_ARCHIVES.map((node) => ({ id: node.targetDirectory, version: node.revision })),
      ],
      workflowPath,
      workflowSha256: pinned?.sha256,
      bindings,
      defaults: { durationSeconds: 4, megapixels: 0.2, seed: 42 },
      validation: {
        fingerprint: '',
        checkedAt: new Date().toISOString(),
        error: actualHash === pinned?.sha256 ? 'COMFY_LEGACY_REVALIDATION_REQUIRED' : 'COMFY_WORKFLOW_HASH_MISMATCH',
      },
    };
    return [profile];
  });
}
