import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComfyGenerationInput, ComfyProfile } from '@/common/chat/document/creation/comfy';
import { ComfyService, type ComfyServiceOptions } from '@process/services/media/comfy/ComfyService';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(workflowMode: 'auto' | 'fixed' = 'auto', prepareWorkflows?: ComfyServiceOptions['prepareWorkflows']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-routing-'));
  directories.push(root);
  const requestId = crypto.randomUUID();
  const componentPath = path.join(root, 'base.safetensors');
  fs.writeFileSync(componentPath, 'same base weights');
  const textGraph = JSON.stringify({ '1': { class_type: 'Text', inputs: { text: '' } } });
  const imageGraph = JSON.stringify({
    '1': { class_type: 'Text', inputs: { text: '' } },
    '2': { class_type: 'LoadImage', inputs: { image: '' } },
  });
  const textPath = path.join(root, 'text.json'),
    imagePath = path.join(root, 'image.json');
  fs.writeFileSync(textPath, textGraph);
  fs.writeFileSync(imagePath, imageGraph);
  const referencePath = path.join(root, 'source.png');
  fs.writeFileSync(referencePath, 'source pixels');
  const text: ComfyProfile = {
    id: 'text',
    family: 'z-image',
    name: 'Same model',
    kind: 'image',
    version: 'r1',
    quantization: 'BF16',
    capabilities: ['text-to-image'],
    state: 'downloaded',
    environment: { root, python: path.join(root, 'python.exe'), baseUrl: 'http://127.0.0.1:8188' },
    components: [
      {
        role: 'diffusion',
        name: 'base',
        path: componentPath,
        version: 'r1',
        precision: 'BF16',
        sha256: crypto.createHash('sha256').update('same base weights').digest('hex'),
      },
    ],
    nodes: [{ id: 'ComfyUI', version: 'r1' }],
    workflowPath: textPath,
    workflowSha256: crypto.createHash('sha256').update(textGraph).digest('hex'),
    bindings: { prompt: [{ nodeId: '1', input: 'text' }] },
    defaults: {},
    workflowMetadata: {
      id: 'text-workflow',
      revision: 'r1',
      tasks: ['text-to-image'],
      inputs: [],
      adapter: 'native',
      preparation: 'ready',
    },
  };
  const image: ComfyProfile = {
    ...text,
    id: 'image',
    capabilities: ['image-to-image'],
    workflowPath: imagePath,
    workflowSha256: crypto.createHash('sha256').update(imageGraph).digest('hex'),
    bindings: { ...text.bindings, image: [{ nodeId: '2', input: 'image' }] },
    workflowMetadata: {
      id: 'image-workflow',
      revision: 'r1',
      tasks: ['image-to-image'],
      inputs: [{ role: 'edit-source', type: 'image', minCount: 1, maxCount: 1, binding: 'image' }],
      adapter: 'native',
      preparation: 'ready',
    },
  };
  const engine = {
    validate: vi.fn(async (_selected: ComfyProfile) => ({ fingerprint: 'environment', loadable: true as const })),
    snapshotFingerprint: vi.fn(async (_selected: ComfyProfile) => 'environment'),
    ensureStarted: vi.fn(async () => undefined),
    generate: vi.fn(async (_selected: ComfyProfile, _input: ComfyGenerationInput) => ({
      promptId: crypto.randomUUID(),
      artifacts: [{ path: path.join(root, 'output.png'), mimeType: 'image/png' }],
    })),
    resume: vi.fn(),
    cancel: vi.fn(async () => undefined),
    stopOwned: vi.fn(),
    clearMemory: vi.fn(async () => undefined),
  };
  const service = new ComfyService({
    filename: path.join(root, 'state.json'),
    engine,
    install: vi.fn(async () => text),
    verifyArtifact: async () => undefined,
    prepareWorkflows,
  });
  service.register(text);
  service.register(image);
  service.bind({
    requestId,
    conversationId: 'chat',
    profileId: text.id,
    family: text.family,
    source: 'local',
    kind: 'image',
    intent: 'generate',
    workflowMode,
    ...(workflowMode === 'fixed' ? { fixedWorkflowId: text.workflowMetadata!.id } : {}),
  });
  const textInput: ComfyGenerationInput = { prompt: 'A scene', requirements: { task: 'text-to-image' } };
  const imageInput: ComfyGenerationInput = {
    prompt: 'Edit this scene',
    requirements: { task: 'image-to-image' },
    references: [{ id: 'source', type: 'image', role: 'edit-source', path: referencePath }],
  };
  return { service, engine, requestId, text, image, textInput, imageInput, referencePath };
}

it('requests workflow preparation before submitting an unbound explicit dimension', () => {
  const { service, requestId } = fixture();
  const match = service.resolveWorkflow(requestId, { prompt: 'a landscape', width: 1280, height: 720 });
  expect(match.selectedProfileId).toBeUndefined();
  expect(match.candidates[0].reasons).toContain('COMFY_INPUT_UNSUPPORTED:width');
  expect(match.action).toBe('prepare-workflow');
});

describe('workflow routing and explicit task attempts', () => {
  it('routes legacy imagePaths through a same-model workflow without changing the selected model', async () => {
    const { service, engine, requestId, text, image, referencePath } = fixture();
    engine.validate.mockImplementation(async (selected) => ({
      fingerprint: `validated-${selected.id}`,
      loadable: true,
    }));
    engine.snapshotFingerprint.mockImplementation(async (selected) => `validated-${selected.id}`);
    const job = service.generate(requestId, text.id, { prompt: 'Use this source', imagePaths: [referencePath] });
    await service.idle();
    expect(service.job(job.id, { requestId })).toMatchObject({ profileId: image.id, status: 'succeeded' });
    expect(engine.generate).toHaveBeenCalledTimes(1);
    expect(engine.generate.mock.calls[0][0]).toMatchObject({
      id: image.id,
      validation: { fingerprint: 'validated-image' },
    });
    expect(service.selection(requestId).profileId).toBe(text.id);
  });

  it('refreshes stale execution evidence with the real generation and reuses it after restart', async () => {
    const { service, engine, requestId, text, textInput } = fixture();
    const initial = service.generate(requestId, text.id, textInput);
    await service.idle();
    expect(service.job(initial.id, { requestId }).status).toBe('succeeded');
    engine.validate.mockClear();
    engine.generate.mockClear();
    engine.snapshotFingerprint.mockResolvedValue('current-environment');
    engine.validate.mockResolvedValue({ fingerprint: 'current-environment', loadable: true });
    engine.generate.mockImplementation(async (selected) => {
      if (selected.validation?.fingerprint !== 'current-environment') throw new Error('COMFY_PROFILE_CHANGED');
      return {
        promptId: crypto.randomUUID(),
        artifacts: [{ path: path.join(text.environment.root, 'output.png'), mimeType: 'image/png' }],
      };
    });
    const job = service.generate(requestId, text.id, { ...textInput, prompt: 'Second actual creative task' });
    await service.idle();
    expect(service.job(job.id, { requestId }).status).toBe('succeeded');
    expect(engine.validate).toHaveBeenCalledTimes(1);
    expect(engine.generate).toHaveBeenCalledTimes(1);
    const restarted = new ComfyService({
      filename: path.join(text.environment.root, 'state.json'),
      engine,
      install: vi.fn(async () => text),
      verifyArtifact: async () => undefined,
    });
    engine.validate.mockClear();
    const reused = restarted.generate(requestId, text.id, { ...textInput, prompt: 'After restart' });
    await restarted.idle();
    expect(restarted.job(reused.id, { requestId }).status).toBe('succeeded');
    expect(engine.validate).not.toHaveBeenCalled();
  });

  it('does not submit a queued variant when the user changes selection during validation', async () => {
    const { service, engine, requestId, text, image, imageInput } = fixture();
    engine.validate.mockImplementation(async () => {
      service.bind({ ...service.selection(requestId), profileId: image.id, selectionRevision: 1 });
      return { fingerprint: 'environment', loadable: true };
    });
    const job = service.generate(requestId, text.id, imageInput);
    await service.idle();
    expect(service.job(job.id, { requestId })).toMatchObject({ status: 'failed', error: 'COMFY_SELECTION_CHANGED' });
    expect(engine.generate).not.toHaveBeenCalled();
  });

  it('does not replace a registered execution recipe while its queued validation is in flight', async () => {
    const { service, engine, requestId, text, image, imageInput } = fixture();
    engine.validate.mockImplementation(async () => {
      service.recordProgressProfile({ ...image, state: 'downloaded', defaults: { seed: 91 } });
      return { fingerprint: 'environment', loadable: true };
    });
    const job = service.generate(requestId, text.id, imageInput);
    await service.idle();
    expect(service.job(job.id, { requestId })).toMatchObject({ status: 'failed', error: 'COMFY_PROFILE_CHANGED' });
    expect(engine.generate).not.toHaveBeenCalled();
    expect(service.profiles().find((entry) => entry.id === image.id)?.defaults.seed).toBe(91);
  });

  it('cannot validate different weights under a generation model selection', () => {
    const { service, engine, requestId, image, imageInput } = fixture();
    const other = service.register({
      ...image,
      id: 'other-weights',
      components: image.components.map((component) => ({ ...component, sha256: 'a'.repeat(64) })),
    });
    expect(() => service.verify(requestId, other.id, imageInput)).toThrow('COMFY_REPAIR_MODEL_CHANGED');
    expect(engine.validate).not.toHaveBeenCalled();
  });

  it('rechecks selection immediately before the engine submits after asynchronous input preparation', async () => {
    const { service, engine, requestId, text, image, textInput } = fixture();
    let submitted = false;
    engine.generate.mockImplementationOnce(async (_selected, _input, _signal, _progress, onSubmitted, onSubmitting) => {
      await Promise.resolve();
      service.bind({ ...service.selection(requestId), profileId: image.id, selectionRevision: 1 });
      onSubmitting?.('late-prompt');
      submitted = true;
      onSubmitted?.('late-prompt');
      return {
        promptId: 'late-prompt',
        artifacts: [{ path: path.join(text.environment.root, 'out.png'), mimeType: 'image/png' }],
      };
    });
    const job = service.generate(requestId, text.id, textInput);
    await service.idle();
    expect(service.job(job.id, { requestId })).toMatchObject({
      status: 'failed',
      error: 'COMFY_SELECTION_CHANGED',
      submissionUncertain: false,
    });
    expect(submitted).toBe(false);
  });

  it('does not submit another prompt after a resumed OOM when the selection changes during cleanup', async () => {
    const { service, engine, requestId, text, image, textInput } = fixture();
    const oom = Object.assign(new Error('terminal OOM'), {
      diagnosis: { category: 'OOM', retryable: false, action: 'REVIEW_MEMORY_BUDGET' },
    });
    engine.generate.mockImplementationOnce(async (_selected, _input, _signal, _progress, onSubmitted) => {
      onSubmitted?.('existing-prompt');
      throw new Error('COMFY_HISTORY_UNAVAILABLE');
    });
    const job = service.generate(requestId, text.id, textInput);
    await service.idle();
    engine.generate.mockClear();
    engine.resume.mockRejectedValueOnce(oom);
    engine.clearMemory = vi.fn(async () => {
      service.bind({ ...service.selection(requestId), profileId: image.id, selectionRevision: 1 });
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    service.job(job.id, { requestId });
    await service.idle();
    now.mockRestore();
    expect(service.job(job.id, { requestId })).toMatchObject({ status: 'failed', error: 'COMFY_SELECTION_CHANGED' });
    expect(engine.generate).not.toHaveBeenCalled();
  });

  it('does not select a verified legacy image workflow for a request without references', async () => {
    const { service, requestId, text, image, referencePath } = fixture();
    const legacy = service.register({
      ...image,
      id: 'legacy-both-caps',
      workflowMetadata: undefined,
      capabilities: ['text-to-image', 'image-to-image'],
    });
    const validation = service.verify(requestId, legacy.id, { prompt: 'Edit', imagePaths: [referencePath] });
    await service.idle();
    expect(service.job(validation.id, { requestId }).status).toBe('succeeded');
    const resolved = service.resolveWorkflow(requestId, { prompt: 'A new scene' });
    expect(resolved.selectedProfileId).toBe(text.id);
    expect(resolved.candidates.find((candidate) => candidate.profileId === legacy.id)?.reasons).toContain(
      'COMFY_INPUT_IMAGE_REQUIRED'
    );
  });

  it('makes a verified legacy route accept declared roles after preparation without contacting the runtime', async () => {
    let enrich = false;
    let metadata: ComfyProfile['workflowMetadata'];
    const { service, engine, requestId, image, imageInput, referencePath } = fixture('auto', (profile) => ({
      profiles: [],
      pending: [],
      matchedCandidateIds: [],
      reusedProfiles:
        enrich && profile.id === 'legacy-reuse'
          ? [{ ...profile, state: 'downloaded', validation: undefined, workflowMetadata: metadata }]
          : [],
    }));
    metadata = image.workflowMetadata;
    const legacy = service.register({ ...image, id: 'legacy-reuse', workflowMetadata: undefined });
    const validation = service.verify(requestId, legacy.id, { prompt: 'Edit', imagePaths: [referencePath] });
    await service.idle();
    const receipt = service.job(validation.id, { requestId });
    expect(service.profiles().find((profile) => profile.id === legacy.id)?.state).toBe('verified');
    service.bind({ requestId, conversationId: 'chat', profileId: legacy.id, intent: 'generate', workflowMode: 'auto' });
    engine.snapshotFingerprint.mockClear().mockRejectedValue(new Error('COMFY_SERVER_UNAVAILABLE'));
    engine.ensureStarted.mockClear();
    enrich = true;
    service.prepareWorkflows(legacy.id);
    expect(service.profiles().find((profile) => profile.id === legacy.id)).toMatchObject({
      state: 'downloaded',
      workflowMetadata: metadata,
    });
    expect(service.resolveWorkflow(requestId, imageInput).selectedProfileId).toBe(legacy.id);
    expect(service.job(validation.id, { requestId })).toEqual(receipt);
    expect(engine.snapshotFingerprint).not.toHaveBeenCalled();
    expect(engine.ensureStarted).not.toHaveBeenCalled();
  });

  it('routes text to image to text within one selected model and captures stable reference bytes', async () => {
    const { service, requestId, text, image, textInput, imageInput } = fixture();
    expect(service.resolveWorkflow(requestId, textInput).selectedProfileId).toBe(text.id);
    const first = service.generate(requestId, text.id, textInput, { taskId: 'text-one', attemptId: 'text-one-a' });
    await service.idle();
    expect(service.job(first.id, { requestId }).status).toBe('succeeded');
    expect(service.resolveWorkflow(requestId, imageInput).selectedProfileId).toBe(image.id);
    const edit = service.generate(requestId, text.id, imageInput, { taskId: 'edit', attemptId: 'edit-a' });
    await service.idle();
    const completed = service.job(edit.id, { requestId });
    expect(completed.profileId).toBe(image.id);
    expect(completed.status).toBe('succeeded');
    expect(fs.readFileSync(completed.snapshot!.references[0].path, 'utf8')).toBe('source pixels');
    expect(service.resolveWorkflow(requestId, textInput).selectedProfileId).toBe(text.id);
    const returned = service.generate(requestId, image.id, textInput, { taskId: 'text-two', attemptId: 'text-two-a' });
    await service.idle();
    expect(service.job(returned.id, { requestId })).toMatchObject({ profileId: text.id, status: 'succeeded' });
    expect(service.selection(requestId).profileId).toBe(text.id);
  });

  it('keeps a fixed text workflow fixed when the new input needs an image workflow', () => {
    const { service, engine, requestId, text, imageInput } = fixture('fixed');
    expect(service.resolveWorkflow(requestId, imageInput).selectedProfileId).toBeUndefined();
    expect(() => service.generate(requestId, text.id, imageInput, { taskId: 'edit', attemptId: 'edit-a' })).toThrow(
      'COMFY_WORKFLOW_PREPARATION_REQUIRED'
    );
    expect(engine.generate).not.toHaveBeenCalled();
  });

  it('accepts distinct tasks with identical input and deduplicates one attempt across profile arguments', async () => {
    const { service, engine, requestId, text, image, textInput } = fixture();
    const first = service.generate(requestId, text.id, textInput, { taskId: 'first', attemptId: 'first-a' });
    const repeat = service.generate(requestId, image.id, textInput, { taskId: 'first', attemptId: 'first-a' });
    const second = service.generate(requestId, text.id, textInput, { taskId: 'second', attemptId: 'second-a' });
    await service.idle();
    expect(repeat.id).toBe(first.id);
    expect(second.id).not.toBe(first.id);
    expect(service.job(second.id, { requestId }).identity?.taskId).toBe('second');
    expect(engine.generate).toHaveBeenCalledTimes(2);
  });

  it('blocks a new workflow attempt while the prior submission outcome is unknown', async () => {
    const { service, engine, requestId, text, image, textInput, imageInput } = fixture();
    engine.generate.mockRejectedValueOnce(new Error('COMFY_SUBMISSION_STATE_UNKNOWN'));
    const first = service.generate(requestId, text.id, textInput, { taskId: 'scene', attemptId: 'original' });
    await service.idle();
    expect(service.job(first.id, { requestId }).submissionUncertain).toBe(true);
    expect(() =>
      service.generate(requestId, image.id, imageInput, {
        taskId: 'scene',
        attemptId: 'changed-route',
        predecessorAttemptId: 'original',
      })
    ).toThrow(`COMFY_TASK_ACTIVE:${first.id}`);
    expect(service.generate(requestId, image.id, textInput, { taskId: 'scene', attemptId: 'original' }).id).toBe(
      first.id
    );
    expect(engine.generate).toHaveBeenCalledTimes(1);
  });

  it.each([
    { mode: 'fixed' as const, preparation: 'ready' as const, error: 'COMFY_WORKFLOW_FIXED' },
    { mode: 'auto' as const, preparation: 'pending' as const, error: 'COMFY_WORKFLOW_PREPARATION_REQUIRED' },
  ])('rejects a $mode predecessor repair when its route is $preparation', async ({ mode, preparation, error }) => {
    const { service, engine, requestId, text, textInput } = fixture(mode);
    engine.generate.mockRejectedValueOnce(new Error('COMFY_MISSING_MODEL'));
    const first = service.generate(requestId, text.id, textInput, { taskId: 'scene', attemptId: 'original' });
    await service.idle();
    expect(service.job(first.id, { requestId })).toMatchObject({ status: 'failed', submissionUncertain: false });
    const repaired = service.register({
      ...text,
      id: 'repaired-text',
      workflowMetadata: { ...text.workflowMetadata!, preparation },
    });
    expect(() =>
      service.generate(requestId, repaired.id, textInput, {
        taskId: 'scene',
        attemptId: 'repair',
        predecessorAttemptId: 'original',
      })
    ).toThrow(error);
    expect(service.activity('chat').jobs).toHaveLength(1);
    expect(engine.generate).toHaveBeenCalledTimes(1);
  });
});
