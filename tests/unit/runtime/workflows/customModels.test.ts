import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  comfyGenerationInputSchema,
  type ComfyGenerationInput,
  type ComfyProfile,
} from '@/common/chat/document/creation/comfy';
import { getComfyModelSetId } from '@/common/chat/document/creation/workflows/identity';
import { ComfyService } from '@process/services/media/comfy/ComfyService';
import { matchComfyWorkflows } from '@process/services/media/comfy/routing/matcher';
import { prepareComfyWorkflowVariants } from '@process/services/media/comfy/routing/preparation';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const digest = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

function fixture(kind: 'image' | 'video') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-custom-model-'));
  directories.push(root);
  const family = kind === 'image' ? 'future-still-v7' : 'future-motion-v9';
  const basePath = path.join(root, 'weights.safetensors');
  fs.writeFileSync(basePath, 'exact custom model bytes');
  const profile = (references: boolean): ComfyProfile => {
    const id = references ? 'custom-references' : 'custom-text';
    const graph = {
      output: {
        class_type: 'CustomGenerate',
        inputs: { text: '', negative: '', width: 0, height: 0, seed: 0, seconds: 0 },
      },
      ...(references
        ? {
            portrait: { class_type: 'LoadImage', inputs: { image: '' } },
            style: { class_type: 'LoadImage', inputs: { image: '' } },
          }
        : {}),
    };
    const source = JSON.stringify(graph);
    const workflowPath = path.join(root, `${id}.json`);
    fs.writeFileSync(workflowPath, source);
    const task = references
      ? kind === 'image'
        ? 'multi-reference-image'
        : 'reference-to-video'
      : kind === 'image'
        ? 'text-to-image'
        : 'text-to-video';
    return {
      id,
      family,
      kind,
      name: 'Registered custom model',
      version: 'custom-release-7',
      quantization: 'BF16',
      capabilities: [task],
      state: 'downloaded',
      environment: { root, python: path.join(root, 'python.exe'), baseUrl: 'http://127.0.0.1:8188' },
      components: [
        {
          role: 'diffusion',
          name: 'custom weights',
          path: basePath,
          version: 'custom-release-7',
          precision: 'BF16',
          sha256: digest('exact custom model bytes'),
        },
      ],
      nodes: [{ id: 'custom-generator', version: 'custom-node-7' }],
      workflowPath,
      workflowSha256: digest(source),
      bindings: {
        prompt: [{ nodeId: 'output', input: 'text' }],
        negativePrompt: [{ nodeId: 'output', input: 'negative' }],
        width: [{ nodeId: 'output', input: 'width' }],
        height: [{ nodeId: 'output', input: 'height' }],
        seed: [{ nodeId: 'output', input: 'seed' }],
        durationSeconds: [{ nodeId: 'output', input: 'seconds' }],
        ...(references
          ? {
              image: [
                { nodeId: 'portrait', input: 'image' },
                { nodeId: 'style', input: 'image' },
              ],
            }
          : {}),
      },
      defaults: {},
      workflowMetadata: {
        id,
        revision: digest(source),
        tasks: [task],
        inputs: references
          ? [
              { type: 'image', role: 'identity', minCount: 1, maxCount: 1, binding: 'image', bindingIndex: 0 },
              { type: 'image', role: 'style', minCount: 1, maxCount: 1, binding: 'image', bindingIndex: 1 },
            ]
          : [],
        adapter: 'native',
        preparation: 'ready',
      },
    };
  };
  const text = profile(false),
    reference = profile(true);
  const portraitPath = path.join(root, 'portrait.png'),
    stylePath = path.join(root, 'style.png');
  fs.writeFileSync(portraitPath, 'identity reference bytes');
  fs.writeFileSync(stylePath, 'style reference bytes');
  const input: ComfyGenerationInput = {
    prompt: 'Preserve the portrait subject and the second image style',
    negativePrompt: 'text, watermark',
    width: 1024,
    height: 576,
    seed: 53,
    ...(kind === 'video' ? { durationSeconds: 10 } : {}),
    requirements: {
      task: kind === 'image' ? 'multi-reference-image' : 'reference-to-video',
      roles: ['identity', 'style'],
    },
    references: [
      { id: 'portrait', type: 'image', role: 'identity', path: portraitPath },
      { id: 'style', type: 'image', role: 'style', path: stylePath },
    ],
  };
  const engine = {
    validate: vi.fn(async () => ({ fingerprint: 'custom-environment', loadable: true as const })),
    snapshotFingerprint: vi.fn(async () => 'custom-environment'),
    ensureStarted: vi.fn(async () => undefined),
    generate: vi.fn(async (_profile: ComfyProfile, _input: ComfyGenerationInput) => ({
      promptId: crypto.randomUUID(),
      artifacts: [
        {
          path: path.join(root, kind === 'image' ? 'output.png' : 'output.mp4'),
          mimeType: `${kind}/${kind === 'image' ? 'png' : 'mp4'}`,
        },
      ],
    })),
    cancel: vi.fn(async () => undefined),
    stopOwned: vi.fn(),
    clearMemory: vi.fn(async () => undefined),
  };
  const options = {
    filename: path.join(root, 'state.json'),
    engine,
    install: vi.fn(async () => text),
    verifyArtifact: vi.fn(async () => undefined),
    prepareWorkflows: (anchor: ComfyProfile, profiles: ComfyProfile[]) =>
      prepareComfyWorkflowVariants(
        anchor,
        path.join(root, 'prepared'),
        { root, candidates: [], baselines: [] },
        profiles
      ),
  };
  const service = new ComfyService(options);
  service.register(text);
  const requestId = crypto.randomUUID();
  service.bind({
    requestId,
    conversationId: `custom-${kind}-chat`,
    profileId: text.id,
    family,
    kind,
    source: 'local',
    intent: 'generate',
    modelConstraint: { modelSetId: getComfyModelSetId(text), selectionRevision: 2, workflowMode: 'auto' },
  });
  return { service, requestId, text, reference, input, engine, options };
}

describe('registered models outside the bundled catalog', () => {
  it.each(['image', 'video'] as const)(
    'returns concrete preparation and continuation instructions for an unresolved custom %s model',
    (kind) => {
      const { service, requestId, text, input, engine } = fixture(kind);
      const prepare = vi.spyOn(service, 'prepareWorkflows');
      const result = service.resolveWorkflow(requestId, input);
      expect(result).toMatchObject({
        action: 'prepare-workflow',
        originalInput: input,
        selectedModel: { id: text.id, family: text.family },
        nextAction: {
          type: 'prepare-workflow-and-continue',
          tool: 'openh3_comfy_resolve_workflow',
          arguments: { action: 'prepare', profileId: text.id },
        },
      });
      expect(result.nextAction?.instruction).toMatch(/resolve.*original requirements.*model-supported input/i);
      expect(result.nextAction?.instruction).toMatch(/model guide.*actual.*schema.*register/i);
      expect(result.nextAction?.instruction).toMatch(/same.*weights.*precision/i);
      expect(result.nextAction?.instruction).toMatch(/exclusions.*supported prompt.*disclos/i);
      expect(result.nextAction?.instruction).toMatch(/explicit conditioning\/CFG/i);
      expect(result.nextAction?.instruction).toMatch(
        /no separate negative-conditioning mechanism was explicitly required/i
      );
      expect(result.nextAction?.instruction).toMatch(/real user generation.*no separate smoke.*adopt-repair/i);
      expect(result.nextAction?.instruction).toMatch(/do not ask the user to construct/i);
      expect(prepare).not.toHaveBeenCalled();
      expect(engine.generate).not.toHaveBeenCalled();
    }
  );

  it.each(['image', 'video'] as const)(
    'diagnoses an unresolved fixed custom %s route without offering automatic variant preparation',
    (kind) => {
      const { service, requestId, text, reference, input, engine } = fixture(kind);
      service.register(reference);
      service.bind({
        ...service.selection(requestId),
        modelConstraint: {
          modelSetId: getComfyModelSetId(text),
          selectionRevision: 2,
          workflowMode: 'fixed',
          fixedWorkflowId: text.workflowMetadata!.id,
        },
      });
      const result = service.resolveWorkflow(requestId, input);
      expect(result).toMatchObject({
        action: 'prepare-workflow',
        originalInput: input,
        nextAction: {
          type: 'diagnose-fixed-workflow',
          profileId: text.id,
          workflowId: text.workflowMetadata!.id,
        },
      });
      expect(result.nextAction).not.toHaveProperty('arguments');
      expect(result.nextAction?.instruction).toMatch(/do not switch.*workflow/i);
      expect(result.nextAction?.instruction).toMatch(/missing required input.*necessary change.*explicit constraint/i);
      expect(engine.generate).not.toHaveBeenCalled();
    }
  );

  it.each(['image', 'video'] as const)(
    'routes and persists an evidenced custom %s variant without a family whitelist',
    async (kind) => {
      const { service, requestId, text, reference, input, engine, options } = fixture(kind);
      expect(service.resolveWorkflow(requestId, input)).toMatchObject({
        action: 'prepare-workflow',
        originalInput: input,
      });
      expect(service.prepareWorkflows(text.id)).toMatchObject({
        profiles: [],
        unmatchedReason: 'COMFY_CATALOG_MODEL_IDENTITY_UNMATCHED',
      });
      service.register(reference);
      const resolved = service.resolveWorkflow(requestId, input);
      expect(resolved.selectedProfileId).toBe(reference.id);
      expect(resolved.candidates.find((candidate) => candidate.profileId === reference.id)?.status).toBe(
        'pending-validation'
      );
      expect(service.profiles().find((profile) => profile.id === reference.id)?.validation).toBeUndefined();

      const first = service.generate(requestId, text.id, input, { taskId: 'custom-output', attemptId: 'first' });
      await service.idle();
      const job = service.job(first.id, { requestId });
      expect(job).toMatchObject({ profileId: reference.id, status: 'succeeded', kind });
      expect(job.snapshot?.parameters).toMatchObject({
        prompt: input.prompt,
        negativePrompt: input.negativePrompt,
        width: 1024,
        height: 576,
        seed: 53,
        ...(kind === 'video' ? { durationSeconds: 10 } : {}),
      });
      expect(job.snapshot?.references.map(({ id, role, sha256 }) => ({ id, role, sha256 }))).toEqual([
        { id: 'portrait', role: 'identity', sha256: digest('identity reference bytes') },
        { id: 'style', role: 'style', sha256: digest('style reference bytes') },
      ]);
      expect(engine.generate).toHaveBeenCalledTimes(1);
      expect(options.verifyArtifact).toHaveBeenCalledWith(
        expect.objectContaining({ mimeType: `${kind}/${kind === 'image' ? 'png' : 'mp4'}` }),
        kind,
        expect.any(AbortSignal),
        expect.objectContaining({ input: expect.objectContaining({ requirements: input.requirements }) })
      );
      expect(service.selection(requestId).profileId).toBe(text.id);

      engine.validate.mockClear();
      const restarted = new ComfyService(options);
      expect(restarted.resolveWorkflow(requestId, input).selectedProfileId).toBe(reference.id);
      expect(restarted.profiles().find((profile) => profile.id === reference.id)?.state).toBe('verified');
      expect(restarted.profiles().find((profile) => profile.id === text.id)?.state).toBe('downloaded');
      const second = restarted.generate(requestId, text.id, input, {
        taskId: 'next-custom-output',
        attemptId: 'second',
      });
      await restarted.idle();
      expect(restarted.job(second.id, { requestId })).toMatchObject({ profileId: reference.id, status: 'succeeded' });
      expect(engine.validate).not.toHaveBeenCalled();
      expect(engine.generate).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['image', 'video'] as const)(
    'does not infer missing reference semantics or substitute another custom %s model',
    (kind) => {
      const { service, requestId, reference, input, engine } = fixture(kind);
      const differentWeights = {
        ...reference,
        id: 'different-weights',
        components: reference.components.map((component) => ({ ...component, sha256: 'a'.repeat(64) })),
      };
      service.register(differentWeights);
      service.register({ ...reference, id: 'unconfirmed-semantics', workflowMetadata: undefined });
      const resolution = service.resolveWorkflow(requestId, input);
      expect(resolution).toMatchObject({ action: 'prepare-workflow', originalInput: input });
      expect(resolution.selectedProfileId).toBeUndefined();
      expect(resolution.candidates.map((candidate) => candidate.profileId)).not.toContain(differentWeights.id);
      expect(
        resolution.candidates.find((candidate) => candidate.profileId === 'unconfirmed-semantics')?.reasons
      ).toContain('COMFY_REFERENCE_SEMANTICS_UNCONFIRMED');
      expect(engine.generate).not.toHaveBeenCalled();
    }
  );

  it('rejects unknown explicit generation parameters instead of silently discarding them', () => {
    expect(() => comfyGenerationInputSchema.parse({ prompt: 'Future model', guidance: 6.5, steps: 28 })).toThrow();
  });

  it('requires declared source inputs even when a custom route also advertises text generation', () => {
    const { reference } = fixture('image');
    const route = {
      ...reference,
      capabilities: ['text-to-image', ...reference.capabilities],
      workflowMetadata: {
        ...reference.workflowMetadata!,
        tasks: ['text-to-image' as const, ...reference.workflowMetadata!.tasks],
      },
    };
    const match = matchComfyWorkflows(route, [route], { prompt: 'Missing required portrait and style sources' });
    expect(match.selectedProfileId).toBeUndefined();
    expect(match.candidates[0].reasons).toContain('COMFY_REFERENCE_COUNT_MISMATCH');
  });
});
