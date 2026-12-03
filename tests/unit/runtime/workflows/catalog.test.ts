import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { readComfyModelGuide } from '@/process/services/media/comfy/planning/modelGuide';
import { loadComfyInstallCatalog } from '@/process/services/media/comfy/planning/catalog';
import { parseComfyWorkflowCatalog } from '@/process/services/media/comfy/routing/catalog';
import {
  validateComfyWorkflow,
  validateComfyReferenceOutputPaths,
} from '@/process/services/runtime/h3WorkflowPreflight';
import type { ComfyProfile } from '@/common/chat/document/creation/comfy';
import { prepareComfyWorkflowVariants } from '@/process/services/media/comfy/routing/preparation';
import { getComfyModelSetId } from '@/common/chat/document/creation/workflows/identity';
import { matchComfyWorkflows } from '@/process/services/media/comfy/routing/matcher';
import { resolveComfyReferenceBindings } from '@/common/chat/document/creation/comfy';
import { graphAlignedVideoDuration } from '@/process/services/media/comfy/routing/videoTiming';

const resources = path.resolve('resources');
const catalog = loadComfyInstallCatalog(resources);
const bundle = JSON.parse(
  fs.readFileSync(path.join(resources, 'skills/comfyui-local/references/workflows.json'), 'utf8')
);

describe('same-model workflow catalog', () => {
  it.each([
    { mode: 't2v', task: 'text-to-video', role: undefined, nodeType: 'MiniMaxH3ImageToVideo' },
    { mode: 'i2v', task: 'image-to-video', role: 'first-frame', nodeType: 'MiniMaxH3ImageToVideo' },
    { mode: 'r2v', task: 'reference-to-video', role: 'reference', nodeType: 'MiniMaxH3ReferenceToVideo' },
  ] as const)(
    'prepares an exact-canvas $mode route without rebuilding a graph or changing model files',
    ({ mode, task, role, nodeType }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-exact-canvas-'));
      try {
        const candidate = catalog.candidates.find((entry) => entry.id === 'h3-matlowai-existing-bundle-discovery')!;
        const components = (candidate.components as Array<Record<string, unknown>>).map((component) => {
          const file = path.join(root, String(component.path));
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, 'registered local weight fixture');
          return {
            role: String(component.role),
            name: path.basename(file),
            path: file,
            version: String(component.revision),
            precision: String(component.precision),
            sha256: String(component.sha256),
          };
        });
        const anchor: ComfyProfile = {
          id: 'installed-h3',
          family: 'h3',
          kind: 'video',
          name: 'Installed H3',
          version: 'pinned-local-runtime',
          quantization: 'INT8 diffusion + NVFP4-AWQ encoder',
          capabilities: ['text-to-video'],
          state: 'verified',
          environment: {
            root: path.join(root, 'runtime'),
            python: path.join(root, 'python.exe'),
            baseUrl: 'http://127.0.0.1:8188',
            launchArgs: ['--models-directory', path.join(root, 'models')],
          },
          components,
          nodes: [
            { id: 'comfyui-core', version: '40c4fcdf513a4523e39d54a9d391908af8df8171' },
            ...(candidate.nodes as Array<Record<string, unknown>>).map((node) => ({
              id: String(node.id),
              version: String(node.revision),
            })),
          ],
          workflowPath: path.join(root, 'anchor.json'),
          bindings: {},
          defaults: {},
          validation: { checkedAt: '2026-12-02', fingerprint: 'anchor-evidence' },
        };
        const prepared = prepareComfyWorkflowVariants(anchor, path.join(root, 'prepared'), catalog);
        const route = prepared.profiles.find(
          (entry) => entry.workflowMetadata?.id === `h3-matlowai-fused-int8-${mode}-exact-canvas-api-v1`
        );
        expect(route).toBeDefined();
        expect(route!.components).toEqual(anchor.components);
        expect(route!.environment).toEqual(anchor.environment);
        expect(route!.nodes).toEqual(anchor.nodes);
        expect(route!.state).toBe('downloaded');
        expect(route!.validation).toBeUndefined();
        expect(route!.workflowMetadata!.evidence?.map(({ kind }) => kind)).toEqual(['recipe']);
        const input = {
          prompt: 'Preserve the requested scene and exclusions.',
          width: 1024,
          height: 576,
          durationSeconds: 10,
          requirements: { task, ...(role ? { roles: [role] } : {}) },
          references: role ? [{ type: 'image' as const, role, path: path.join(root, 'reference.png') }] : [],
        };
        expect(matchComfyWorkflows(anchor, [anchor, ...prepared.profiles], input).selectedProfileId).toBe(route!.id);
        expect(resolveComfyReferenceBindings(route!, input)).toEqual(role ? [{ nodeId: '901', input: 'image' }] : []);
        expect(matchComfyWorkflows(anchor, [route!], { ...input, width: 576, height: 1024 }).selectedProfileId).toBe(
          route!.id
        );
        expect(
          matchComfyWorkflows(anchor, [route!], { ...input, negativePrompt: 'do not silently discard' })
            .selectedProfileId
        ).toBeUndefined();
        const graph = JSON.parse(fs.readFileSync(route!.workflowPath, 'utf8'));
        expect(graph['131']).toMatchObject({
          class_type: nodeType,
          inputs: { width: 1024, height: 576, length: ['132', 1] },
        });
        expect(graph['115']).toBeUndefined();
        expect(graph['132'].inputs['values.a']).toEqual(['133', 0]);
        expect(graphAlignedVideoDuration(route!, 10)).toBe(10.125);
        const fixture = JSON.parse(fs.readFileSync('tests/unit/runtime/workflows/h3SchemaFixture.json', 'utf8'));
        const schema = { ...fixture.objectInfo, ...fixture.exactCanvasObjectInfo };
        const catalogRoute = bundle.variants.find((entry: { id: string }) => entry.id === route!.workflowMetadata!.id);
        const schemaHash = crypto
          .createHash('sha256')
          .update(`${JSON.stringify(schema, null, 2)}\n`)
          .digest('hex');
        expect(schemaHash).toBe(fixture.exactCanvasSchemaSha256);
        expect(schemaHash).toBe(catalogRoute.derivation.runtimeSchemaEvidence.schemaSha256);
        expect(fixture.exactCanvasSource.classSha256).toBe(
          'd1bdf3f8c66ef20ff11c35203d2c266a88dcf8cc00c65dbb0aea2b1dd16befd6'
        );
        validateComfyWorkflow(graph, schema);
        const invalidFrames = structuredClone(graph);
        invalidFrames['131'].inputs.length = ['132', 0];
        expect(() => validateComfyWorkflow(invalidFrames, schema)).toThrow('H3_WORKFLOW_PREFLIGHT');
        if (role) {
          validateComfyReferenceOutputPaths(graph, schema, ['901']);
          const disconnected = structuredClone(graph);
          delete disconnected['131'].inputs[mode === 'i2v' ? 'first_frame' : 'ref_images.ref_image_0'];
          expect(() => validateComfyReferenceOutputPaths(disconnected, schema, ['901'])).toThrow(
            'COMFY_REFERENCE_INPUT_DISCONNECTED'
          );
        }
        const stored = JSON.parse(JSON.stringify(route)) as ComfyProfile;
        expect(matchComfyWorkflows(anchor, [stored], input).selectedProfileId).toBe(route!.id);
        const repeated = prepareComfyWorkflowVariants(anchor, path.join(root, 'prepared'), catalog, prepared.profiles);
        expect(repeated.profiles).toEqual([]);
        expect(repeated.reusedProfiles!.find(({ id }) => id === route!.id)?.state).toBe('downloaded');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('prepares and resolves the exact two-role H3 recipe with its original model, dimensions and INT frame path', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-two-reference-recipe-'));
    try {
      const candidate = catalog.candidates.find((entry) => entry.id === 'h3-matlowai-existing-bundle-discovery')!;
      const components = (candidate.components as Array<Record<string, unknown>>).map((component) => {
        const file = path.join(root, String(component.path));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'registered weight fixture');
        return {
          role: String(component.role),
          name: path.basename(file),
          path: file,
          version: String(component.revision),
          precision: String(component.precision),
          sha256: String(component.sha256),
        };
      });
      const anchor: ComfyProfile = {
        id: 'existing-h3',
        family: 'h3',
        kind: 'video',
        name: 'Existing H3',
        version: 'existing-v1',
        quantization: 'INT8 diffusion + NVFP4-AWQ encoder + INT8 video VAE + FP32 audio VAE',
        capabilities: ['text-to-video'],
        state: 'verified',
        environment: {
          root: path.join(root, 'runtime'),
          python: path.join(root, 'python.exe'),
          baseUrl: 'http://127.0.0.1:8188',
          launchArgs: ['--models-directory', path.join(root, 'models')],
        },
        components,
        nodes: [
          { id: 'comfyui-core', version: '40c4fcdf513a4523e39d54a9d391908af8df8171' },
          ...(candidate.nodes as Array<Record<string, unknown>>).map((node) => ({
            id: String(node.id),
            version: String(node.revision),
          })),
        ],
        workflowPath: path.join(root, 'original.json'),
        bindings: {},
        defaults: {},
        validation: { checkedAt: '2026-12-02', fingerprint: 'original-only' },
      };
      const output = path.join(root, 'prepared');
      const prepared = prepareComfyWorkflowVariants(anchor, output, catalog);
      const route = prepared.profiles.find(
        (profile) => profile.workflowMetadata?.id === 'h3-matlowai-fused-int8-identity-style-r2v-api-v1'
      );
      expect(route).toBeDefined();
      expect(route!.components).toEqual(anchor.components);
      expect(route!.environment).toEqual(anchor.environment);
      expect(route!.state).toBe('downloaded');
      expect(route!.validation).toBeUndefined();
      expect(route!.workflowMetadata!.evidence?.map(({ kind }) => kind)).toEqual(['recipe']);
      const input = {
        prompt:
          '<Picture 1> defines the person; <Picture 2> defines the scene and style. Preserve every original prohibition as affirmative prompt instructions.',
        width: 1024,
        height: 576,
        durationSeconds: 10,
        requirements: {
          task: 'reference-to-video' as const,
          roles: ['identity', 'style'] as Array<'identity' | 'style'>,
        },
        references: [
          { id: 'person', type: 'image' as const, role: 'identity' as const, path: path.join(root, 'person.png') },
          { id: 'scene', type: 'image' as const, role: 'style' as const, path: path.join(root, 'scene.png') },
        ],
      };
      const match = matchComfyWorkflows(anchor, [anchor, ...prepared.profiles], input);
      expect(match.selectedProfileId).toBe(route!.id);
      expect(resolveComfyReferenceBindings(route!, input)).toEqual([
        { nodeId: '901', input: 'image' },
        { nodeId: '903', input: 'image' },
      ]);
      const graph = JSON.parse(fs.readFileSync(route!.workflowPath, 'utf8'));
      expect(graph['131'].inputs).toMatchObject({
        width: 1024,
        height: 576,
        length: ['132', 1],
        'ref_images.ref_image_0': ['901', 0],
        'ref_images.ref_image_1': ['903', 0],
      });
      expect(graph['132'].inputs.expression).toBe('max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17');
      expect(graph['132'].inputs['values.a']).toEqual(['133', 0]);
      expect(graph['130'].inputs.fps).toBe(24);
      expect(graphAlignedVideoDuration(route!, 10)).toBe(10.125);
      expect(route!.bindings.width).toEqual([{ nodeId: '131', input: 'width' }]);
      expect(route!.bindings.height).toEqual([{ nodeId: '131', input: 'height' }]);
      expect(route!.bindings.negativePrompt).toBeUndefined();
      expect(
        matchComfyWorkflows(anchor, [route!], { ...input, negativePrompt: 'must not silently drop' }).selectedProfileId
      ).toBeUndefined();
      const persisted = JSON.parse(JSON.stringify(route)) as ComfyProfile;
      expect(matchComfyWorkflows(anchor, [persisted], input).selectedProfileId).toBe(route!.id);
      const repeated = prepareComfyWorkflowVariants(anchor, output, catalog, prepared.profiles);
      expect(repeated.profiles).toEqual([]);
      expect(repeated.reusedProfiles!.find(({ id }) => id === route!.id)?.state).toBe('downloaded');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('materializes reference and text routes from one installed model set, preserving the runtime and clearing verification', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-workflow-preparation-'));
    try {
      const candidate = catalog.candidates.find((entry) => entry.id === 'z-image-turbo-bf16-discovery')!;
      const components = (candidate.components as Array<Record<string, unknown>>).map((component) => {
        const file = path.join(root, 'models', String(component.directory), 'existing', `renamed-${component.name}`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'existing fixture weights; identity is supplied by the registered profile');
        return {
          role: String(component.role),
          name: path.basename(file),
          path: file,
          version: String(component.revision),
          precision: String(component.precision),
          sha256: String(component.sha256),
        };
      });
      const profile: ComfyProfile = {
        id: 'installed-z-image',
        family: 'z-image',
        kind: 'image',
        name: 'Existing Z-Image Turbo',
        version: 'pinned-v1',
        quantization: 'BF16',
        capabilities: ['text-to-image'],
        state: 'verified',
        environment: { root, python: path.join(root, 'python.exe'), baseUrl: 'http://127.0.0.1:8188' },
        components,
        nodes: [{ id: 'ComfyUI', version: 'actual-existing-core' }],
        workflowPath: path.join(root, 'original.json'),
        bindings: {},
        defaults: {},
        validation: { checkedAt: '2026-11-10', fingerprint: 'original-only' },
      };
      const result = prepareComfyWorkflowVariants(profile, path.join(root, 'prepared'), catalog);
      expect(result.pending).toEqual([]);
      expect(result.profiles).toHaveLength(2);
      const image = result.profiles.find((entry) => entry.workflowMetadata?.tasks.includes('image-to-image'))!;
      const graph = JSON.parse(fs.readFileSync(image.workflowPath, 'utf8'));
      expect(graph['57:28'].inputs.unet_name).toBe(`existing/renamed-z_image_turbo_bf16.safetensors`);
      expect(graph['57:3'].inputs.latent_image).toEqual(['103', 0]);
      expect(image.components).toEqual(profile.components);
      expect(image.environment).toEqual(profile.environment);
      expect(image.nodes).toEqual(profile.nodes);
      expect(image.state).toBe('downloaded');
      expect(image.validation).toBeUndefined();
      expect(image.workflowMetadata).toMatchObject({ preparation: 'ready', revision: image.workflowSha256 });
      expect(crypto.createHash('sha256').update(fs.readFileSync(image.workflowPath)).digest('hex')).toBe(
        image.workflowSha256
      );
      expect(image.workflowMetadata?.evidence?.[0].workflowHash).toBe(image.workflowSha256);
      const reused = prepareComfyWorkflowVariants(image, path.join(root, 'prepared'), catalog);
      expect(reused.profiles).toHaveLength(1);
      expect(reused.reusedProfiles?.map((entry) => entry.id)).toEqual([image.id]);
      expect(reused.reusedProfiles?.[0].validation).toBeUndefined();
      const inventory = prepareComfyWorkflowVariants(image, path.join(root, 'prepared'), catalog, result.profiles);
      expect(inventory.profiles).toEqual([]);
      expect(inventory.reusedProfiles).toHaveLength(2);
      expect(
        prepareComfyWorkflowVariants(
          {
            ...profile,
            components: components.map((component) => Object.assign({}, component, { sha256: undefined })),
          },
          path.join(root, 'unknown'),
          catalog
        )
      ).toMatchObject({ profiles: [], unmatchedReason: 'COMFY_CATALOG_MODEL_IDENTITY_UNMATCHED' });
      const unavailable = prepareComfyWorkflowVariants(
        { ...profile, nodes: [{ id: 'unrelated-runtime', version: 'v1' }] },
        path.join(root, 'missing'),
        catalog
      );
      expect(unavailable.profiles).toEqual([]);
      expect(unavailable.pending.map((entry) => entry.reason)).toEqual([
        'COMFY_WORKFLOW_NODES_REQUIRED',
        'COMFY_WORKFLOW_NODES_REQUIRED',
      ]);
      const legacyCandidate = catalog.candidates.find((entry) => entry.id === 'h3-matlowai-existing-bundle-discovery')!;
      const legacyComponents = (legacyCandidate.components as Array<Record<string, unknown>>).map((component) => {
        const file = path.join(root, String(component.path));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'existing legacy model fixture');
        return {
          role: component.role === 'text-encoder' ? 'encoder' : String(component.role),
          name: path.basename(file),
          path: file,
          version: String(component.revision),
          precision: component.role === 'text-encoder' ? 'NVFP4-AWQ' : 'INT8-ConvRot',
          sha256: String(component.sha256),
        };
      });
      const legacy: ComfyProfile = {
        ...profile,
        id: 'existing-legacy-h3',
        family: 'h3',
        kind: 'video',
        components: legacyComponents,
        nodes: [
          { id: 'ComfyUI', version: 'v0.35.0' },
          ...(legacyCandidate.nodes as Array<Record<string, unknown>>).map((node) => ({
            id: String(node.repository).split('/').at(-1)! + '-' + node.revision,
            version: String(node.revision),
          })),
        ],
      };
      const legacyPrepared = prepareComfyWorkflowVariants(legacy, path.join(root, 'legacy-prepared'), catalog);
      expect(legacyPrepared.pending).toEqual([]);
      expect(legacyPrepared.profiles).toHaveLength(7);
      expect(legacyPrepared.profiles[0].components.find((component) => component.role === 'encoder')).toBeDefined();
      const canonicalLegacy = {
        ...legacy,
        components: legacy.components.map((component) =>
          Object.assign({}, component, { role: component.role === 'encoder' ? 'text-encoder' : component.role })
        ),
      };
      expect(getComfyModelSetId(legacy)).toBe(getComfyModelSetId(canonicalLegacy));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains the baseline while preparing the evidenced reference route with no new weights', () => {
    const recipe = readComfyModelGuide('z-image', 'z-image-turbo-bf16-discovery', resources).recipe!;
    expect(recipe.workflow.id).toBe('z-image-turbo-bf16-api-discovery');
    expect(recipe.workflows.map((workflow) => workflow.id)).toEqual([
      'z-image-turbo-bf16-api-discovery',
      'z-image-turbo-bf16-img2img-api-v1',
    ]);
    const routes = parseComfyWorkflowCatalog(catalog).filter((entry) => entry.family === 'z-image');
    expect(routes[1].metadata.inputs).toEqual([
      { role: 'edit-source', type: 'image', minCount: 1, maxCount: 1, binding: 'image', bindingIndex: 0 },
    ]);
    expect(routes[1].preparation.additionalBytes).toBe(0);
    expect(routes[1].preparation.sharedComponents).toEqual(routes[0].preparation.sharedComponents);
    expect(routes[1].metadata.preparation).toBe('pending');
    expect(routes[1].metadata.evidence?.map((item) => item.kind)).toEqual(['recipe']);
    const graph = bundle.variants[0].graph;
    expect(graph['57:3'].inputs).toMatchObject({ denoise: 0.55, latent_image: ['103', 0] });
    expect(graph['102'].inputs).toEqual({ pixels: ['101', 0], vae: ['57:29', 0] });
    expect(graph['57:13']).toBeUndefined();
  });

  it('checks every shipped variant, binding and component identity across all eight families', () => {
    const entries = parseComfyWorkflowCatalog(catalog);
    expect(new Set(entries.map(({ family }) => family)).size).toBe(8);
    expect(entries).toHaveLength(catalog.baselines.length);
    expect(
      entries
        .filter(({ metadata }) => metadata.inputs.some(({ role }) => role === 'identity'))
        .map(({ metadata }) => metadata.id)
    ).toEqual(['h3-matlowai-fused-int8-identity-style-r2v-api-v1']);
    const broken = structuredClone(catalog);
    broken.baselines[0].graphSha256 = '0'.repeat(64);
    expect(() => parseComfyWorkflowCatalog(broken)).toThrow('COMFY_CATALOG_GRAPH_MISMATCH');
    const wrongModel = structuredClone(catalog);
    const component = (wrongModel.baselines[0].components as Array<{ sha256: string }>)[0];
    component.sha256 = '0'.repeat(64);
    expect(() => parseComfyWorkflowCatalog(wrongModel)).toThrow('COMFY_CATALOG_COMPONENT_IDENTITY');
  });

  it('restores the source-backed Qwen second image without claiming local multi-image execution', () => {
    const route = bundle.variants.find((entry: { id: string }) => entry.id.includes('two-image'));
    validateComfyWorkflow(route.graph, bundle.workflows[1].conversion.sourceDerivedObjectInfo);
    expect(route.bindings.image).toEqual([
      { nodeId: '41', input: 'image' },
      { nodeId: '83', input: 'image' },
    ]);
    for (const node of ['170:149', '170:151']) {
      expect(route.graph[node].inputs.image2).toEqual(bundle.workflows[1].conversion.convertedApi[node].inputs.image2);
    }
    expect(route.workflowMetadata.inputs.map((input: { role: string }) => input.role)).toEqual([
      'edit-source',
      'reference',
    ]);
    expect(route.verifiedOnThisMachine).toBe(false);
  });

  it('keeps H3 embedded routes on the legacy fused set and does not advertise missing media adapters', () => {
    const entries = parseComfyWorkflowCatalog(catalog).filter(({ family }) => family === 'h3');
    expect(entries.map(({ metadata }) => metadata.tasks[0])).toEqual([
      'text-to-video',
      'image-to-video',
      'reference-to-video',
      'reference-to-video',
      'text-to-video',
      'image-to-video',
      'reference-to-video',
    ]);
    const embedded = JSON.parse(
      fs.readFileSync('packages/desktop/src/process/services/runtime/h3EmbeddedWorkflows.json', 'utf8')
    );
    for (const entry of entries) {
      const workflow = bundle.variants.find((item: { id: string }) => item.id === entry.metadata.id);
      const source = workflow.derivation.originalTemplate;
      expect(crypto.createHash('sha256').update(Buffer.from(embedded[source.path], 'base64')).digest('hex')).toBe(
        source.sha256
      );
      expect(entry.metadata.adapter).toBe('native');
      expect(entry.metadata.inputs.every(({ type }) => type === 'image')).toBe(true);
      expect(entry.preparation.additionalBytes).toBe(0);
    }
    expect(entries[0].metadata.inputs).toEqual([]);
    expect(entries[1].metadata.inputs[0].role).toBe('first-frame');
  });

  it('validates both H3 references, exact canvas and INT frame output against captured runtime schemas', () => {
    const route = bundle.variants.find(
      (entry: { id: string }) => entry.id === 'h3-matlowai-fused-int8-identity-style-r2v-api-v1'
    );
    const fixture = JSON.parse(
      fs.readFileSync(path.resolve('tests/unit/runtime/workflows/h3SchemaFixture.json'), 'utf8')
    );
    const schema = fixture.objectInfo;
    const hash = (value: unknown) =>
      crypto
        .createHash('sha256')
        .update(`${JSON.stringify(value, null, 2)}\n`)
        .digest('hex');
    expect(hash(schema)).toBe(route.derivation.runtimeSchemaEvidence.schemaSha256);
    expect(fixture.schemaSha256).toBe(route.derivation.runtimeSchemaEvidence.schemaSha256);
    expect(route.requiredNodes[0].version).toBe('40c4fcdf513a4523e39d54a9d391908af8df8171');
    expect(route.derivation.parentRecipe).toEqual({
      id: 'h3-matlowai-fused-int8-r2v-api-v1',
      graphSha256: 'b8889f2919f64ddd75f6c9fda35cfcaea4b44d54d600fb16e0b8a49f3cef5d6e',
    });
    expect(route.derivation.schemaSources[0].classes[0]).toMatchObject({
      name: 'MiniMaxH3ReferenceToVideo',
      sha256: '47df0d6d13cb02aa4f69b50a7f8d0f6c1639c1fb5e0f69bf8fc57dd4cb752db8',
    });
    expect(schema.MiniMaxH3ReferenceToVideo.input.optional.ref_images[1].template).toMatchObject({
      prefix: 'ref_image_',
      max: 9,
    });
    expect(schema.ComfyMathExpression.output[1]).toBe('INT');
    validateComfyWorkflow(route.graph, schema);
    validateComfyReferenceOutputPaths(route.graph, schema, ['901', '903']);
    const invalid = structuredClone(route.graph);
    invalid['131'].inputs.length = ['132', 0];
    expect(() => validateComfyWorkflow(invalid, schema)).toThrow('H3_WORKFLOW_PREFLIGHT');
    const disconnected = structuredClone(route.graph);
    delete disconnected['131'].inputs['ref_images.ref_image_1'];
    expect(() => validateComfyReferenceOutputPaths(disconnected, schema, ['901', '903'])).toThrow(
      'COMFY_REFERENCE_INPUT_DISCONNECTED'
    );
    expect(route.graph['131'].inputs.width / route.graph['131'].inputs.height).toBe(16 / 9);
    expect(route.verifiedOnThisMachine).toBe(false);
    expect(route.workflowMetadata.preparation).toBe('pending');
    expect(route.workflowMetadata.evidence.map((entry: { kind: string }) => entry.kind)).toEqual(['recipe']);
  });
});
