import fs from 'node:fs/promises';
import { accountDefaultMarker, accountMediaFetch, desktopMediaContext } from './accountMediaChannel';
import path from 'node:path';
import { imageBytesToDataUrl } from '@/common/chat/document/creation/imagesApi';
import { saveGeneratedImage } from '@/common/chat/imageGenCore';
import { generatedImageToolResult } from '@/common/chat/document/creation/toolResults';
import type { CloudVideoInput, CloudVideoJob } from '@/common/chat/document/creation/cloudVideo';
import type { TemplateSnapshot } from '@/common/contentCatalog/snapshot';
import {
  accountMediaCatalog,
  accountMediaCatalogV2,
  normalizeAccountMediaInput,
  type AccountMediaCatalogAny,
  type AccountMediaInputV2,
  type AccountMediaMode,
  type AccountMediaModelV2,
  type AccountMediaRole,
} from '@/common/chat/document/creation/accountMedia';
import { validLegacyVideoSize, VideoSubmissionNotice } from './videoSubmission';
import { prepareAccountReferences } from './referenceImages';

const env = (name: string) => process.env['OPENH3_' + name] ?? process.env['AIONUI_' + name];
const workspace = () => process.env.OPENH3_MEDIA_WORKSPACE || process.cwd();
export function accountCreationSelected(kind: 'image' | 'video') {
  return (
    env('CREATION_KIND') === kind &&
    env('CREATION_SOURCE') === 'cloud' &&
    env('CREATION_MODEL')?.startsWith('account-media:') === true
  );
}
/** One tool invocation keeps its first opaque selection and authenticates its target once. */
export type AccountMediaSelectionSnapshot = {
  defaultMarker?: string;
  target?: { accountId: string; modelId: string };
};
function accountDefaultSelection(kind: 'image' | 'video'): AccountMediaSelectionSnapshot | undefined {
  if (
    !env('CREATION_REQUEST_ID')?.trim() &&
    process.env.OPENH3_MEDIA_DEFAULTS_DISABLED !== '1' &&
    !env('CREATION_KIND')?.trim() &&
    !env('CREATION_SOURCE')?.trim() &&
    !!env('CONVERSATION_ID')?.trim()
  ) {
    const defaultMarker = accountDefaultMarker(kind);
    if (defaultMarker) return { defaultMarker };
  }
}
export function canCheckAccountDefault(kind: 'image' | 'video') {
  return !!accountDefaultSelection(kind);
}
/** Capture at the callback's first routing decision, before any asynchronous work. */
export function accountMediaSelection(kind: 'image' | 'video'): AccountMediaSelectionSnapshot | undefined {
  return accountCreationSelected(kind) ? {} : accountDefaultSelection(kind);
}
function assertSelectionUnchanged(kind: 'image' | 'video', selection: AccountMediaSelectionSnapshot) {
  if (selection.defaultMarker !== undefined && selection.defaultMarker !== accountDefaultMarker(kind))
    throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
}
export function canRecoverAccountVideo(): boolean {
  return (
    !env('CREATION_REQUEST_ID')?.trim() &&
    !env('CREATION_KIND')?.trim() &&
    !env('CREATION_SOURCE')?.trim() &&
    !!env('CONVERSATION_ID')?.trim() &&
    !!desktopMediaContext()
  );
}
async function request(
  kind: 'image' | 'video' | 'context' | 'video-replay',
  payload: Record<string, unknown>,
  signal?: AbortSignal
) {
  const conversationId = env('CONVERSATION_ID');
  if (!conversationId) throw new Error('CLOUD_MEDIA_RUNTIME_REQUIRED');
  const requestId = env('CREATION_REQUEST_ID')?.trim() || undefined;
  const timeout = AbortSignal.timeout(
    kind === 'context' || (kind === 'video-replay' && !payload.refresh) ? 15000 : 310000
  );
  const response = await accountMediaFetch(
    '/api/cloud-video/account-' + kind,
    {
      'content-type': 'application/json',
      'x-openh3-runtime-token': env('RUNTIME_TOKEN') ?? '',
      'x-openh3-user-id': env('USER_ID') ?? '',
    },
    JSON.stringify({ ...payload, requestId, conversationId, required: !!requestId }),
    signal ? AbortSignal.any([timeout, signal]) : timeout
  );
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as { error?: unknown };
    if (kind === 'video-replay' || kind === 'video') {
      const notice = VideoSubmissionNotice.fromResponse(error);
      if (notice) throw notice;
    }
    throw new Error(
      typeof error.error === 'string' && /^[A-Z0-9_]+$/.test(error.error)
        ? error.error
        : `CLOUD_MEDIA_HTTP_${response.status}`
    );
  }
  return response;
}

export const ACCOUNT_MEDIA_AGENT_RULES =
  'Read the selected account model capability catalog before generating. Use its modes, reference limits, size/ratio choices and duration constraints. If a requested parameter is outside the model range, choose the nearest valid value, generate directly and tell the user what changed in their language. Never drop, reorder or replace attached images to fit a model. Reference paths must be local files in this conversation workspace. For an actual user attachment stored in the managed upload directory or explicitly picked outside the workspace, first use available file tools to copy the unchanged attachment into the workspace, preserve its original, and pass the staged path with the same role; do not ask the user to upload it again. If the selected model cannot use all images in the requested roles, do not submit: explain in plain language what it can do, name compatible models actually listed in the catalog and their reference counts, reassure the user that their images are still attached, and say to choose one in the creation menu and send again. Do not mention byte sizes or MIME unless automatic compression still leaves an image too large or its format is unsupported. Avoid internal submission or model-switch status wording in user replies. Never change models automatically because prices differ. Preserve the original submissionId and never repeat a generation to query status.';

/** Resolve the currently bound model through the authenticated desktop/Core channel. */
export async function accountMediaCapabilities(
  kind: 'image' | 'video',
  selection?: AccountMediaSelectionSnapshot
): Promise<{ catalog: AccountMediaCatalogAny; modelId: string } | undefined> {
  if (selection) assertSelectionUnchanged(kind, selection);
  const response = await request('context', { kind, expectedDefaultMarker: selection?.defaultMarker });
  if (response.status === 204) return;
  const value = (await response.json()) as { catalog: unknown; modelId: string };
  const catalog = accountMediaCatalogV2.safeParse(value.catalog);
  const context = {
    catalog: catalog.success ? catalog.data : accountMediaCatalog.parse(value.catalog),
    modelId: value.modelId,
  };
  if (selection) {
    assertSelectionUnchanged(kind, selection);
    const target = { accountId: context.catalog.account_key, modelId: context.modelId };
    if (
      selection.target &&
      (selection.target.accountId !== target.accountId || selection.target.modelId !== target.modelId)
    )
      throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    selection.target ??= target;
  }
  return context;
}

export async function accountMediaDescription(kind: 'image' | 'video'): Promise<string> {
  if (!accountCreationSelected(kind) && !canCheckAccountDefault(kind)) return ACCOUNT_MEDIA_AGENT_RULES;
  try {
    const context = await accountMediaCapabilities(kind);
    const selected = context?.catalog.models.find((model) => model.model_id === context.modelId);
    return (
      ACCOUNT_MEDIA_AGENT_RULES +
      (selected
        ? ' Current selected model catalog: ' + JSON.stringify(selected)
        : ' The catalog is unavailable; query capabilities before submission.')
    );
  } catch {
    return ACCOUNT_MEDIA_AGENT_RULES + ' The catalog is unavailable; query capabilities before submission.';
  }
}

export function accountMediaFailure(error: unknown): string {
  const code = error instanceof Error ? error.message : 'CLOUD_MEDIA_INPUT_INVALID';
  if (code === 'CLOUD_MEDIA_SIZE_UNSUPPORTED' && error instanceof Error && 'beforeReservation' in error)
    return JSON.stringify({
      code,
      automaticRetryAllowed: false,
      instruction:
        'No video was submitted. Correct the width and height using positive whole numbers up to 4096 each. Use the same submissionId for the corrected parameters.',
    });
  if (code === 'CLOUD_VIDEO_SUBMISSION_AMBIGUOUS')
    return JSON.stringify({
      code,
      automaticRetryAllowed: false,
      stopPolling: true,
      instruction:
        'Multiple historical videos match this submissionId. Do not choose one or submit again. Use the exact original spelling or look up the saved job ID with openh3_cloud_video_status.',
    });
  const actualMediaProblem = [
    'CLOUD_MEDIA_REFERENCE_TOO_LARGE',
    'CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED',
    'CLOUD_MEDIA_REFERENCE_FORMAT',
  ].includes(code);
  const capabilityProblem = ['CLOUD_MEDIA_CAPABILITY_UNSUPPORTED', 'CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED'].includes(
    code
  );
  return JSON.stringify({
    code,
    ...((error as { diagnosis?: unknown })?.diagnosis
      ? { diagnosis: (error as { diagnosis: unknown }).diagnosis }
      : {}),
    automaticRetryAllowed: false,
    userExplanation: actualMediaProblem
      ? 'Explain this image size or format problem in plain language in the user language. Their images are still attached. A size error applies after automatic compression; use the actual format or byte limit only when relevant to this problem.'
      : capabilityProblem
        ? 'Explain in plain language in the user language which listed models can do this and their reference counts. Reassure the user that their images are still attached, then tell them to choose a compatible model in the creation menu and send again. Do not mention byte sizes or MIME, internal submission state, or whether a model was automatically switched. Keep diagnostic codes and internal flags for your reasoning only.'
        : 'Explain the actual problem and the next useful action in plain user words. Keep diagnostic codes and internal flags for your reasoning only. Do not mention byte sizes, MIME, internal submission state or model-switch status. Do not suggest a different model unless the catalog and this error show that its capabilities solve the problem.',
  });
}

function selectedV2(
  context: { catalog: AccountMediaCatalogAny; modelId: string },
  mode: AccountMediaMode,
  count: number
): AccountMediaModelV2 | undefined {
  if (!('version' in context.catalog)) return;
  const selected = context.catalog.models.find((model) => model.model_id === context.modelId);
  if (!selected) throw new Error('CLOUD_MEDIA_MODEL_UNAVAILABLE');
  if (!selected.modes.includes(mode) || (count && (!selected.image_input || count > selected.image_input.max_count))) {
    throw Object.assign(
      new Error(
        selected.modes.includes(mode) ? 'CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED' : 'CLOUD_MEDIA_CAPABILITY_UNSUPPORTED'
      ),
      {
        diagnosis: {
          selectedModel: { model_id: selected.model_id, display_name: selected.display_name },
          requestedMode: mode,
          referenceCount: count,
          maxCount: selected.image_input?.max_count ?? 0,
          compatibleModels: context.catalog.models
            .filter(
              (model) =>
                model.kind === selected.kind &&
                model.modes.includes(mode) &&
                (!count || (model.image_input && model.image_input.max_count >= count))
            )
            .map(({ model_id, display_name, image_input }) => ({
              model_id,
              display_name,
              maxReferenceCount: image_input?.max_count ?? 0,
            })),
          automaticModelSwitchAllowed: false,
          preserveAttachedImages: true,
          nextAction:
            'Use plain user words: say what the current model supports, name compatible listed models and their reference counts, reassure the user that their images are still attached, and ask them to choose a model in the creation menu and send again. Omit byte sizes, MIME and internal-state wording. Preserve all images and leave model selection to the user.',
        },
      }
    );
  }
  return selected;
}

function size(width?: number, height?: number) {
  if (!width && !height) return undefined;
  if (!width || !height) throw new Error('CLOUD_MEDIA_SIZE_PAIR_REQUIRED');
  return `${width}x${height}`;
}

export async function accountImage(
  prompt: string,
  imageUris?: string[],
  width?: number,
  height?: number,
  templateSnapshot?: TemplateSnapshot,
  options?: { size?: string; ratio?: string; seed?: number },
  selection = accountMediaSelection('image')
) {
  if (!selection) return;
  const context = await accountMediaCapabilities('image', selection);
  if (!context) return;
  const mode = imageUris?.length ? 'image_edit' : 'text_to_image';
  const model = selectedV2(context, mode, imageUris?.length ?? 0);
  let adjustments: ReturnType<typeof normalizeAccountMediaInput>['adjustments'] = [];
  let response: Response;
  if (model) {
    const references = imageUris?.length
      ? await prepareAccountReferences(
          workspace(),
          imageUris.map((file) => ({ path: file.startsWith('@') ? file.slice(1) : file, role: 'reference' })),
          {
            max_count: model.image_input!.max_count,
            max_bytes: model.image_input!.max_bytes,
            max_total_bytes: model.image_input!.max_total_bytes,
            mime_types: model.image_input!.mime_types,
          }
        )
      : undefined;
    const normalized = normalizeAccountMediaInput(model, {
      prompt,
      mode,
      references,
      size: options?.size ?? size(width, height),
      ratio: options?.ratio,
      ...(options?.seed !== undefined ? { options: { seed: options.seed } } : {}),
    });
    adjustments = normalized.adjustments;
    assertSelectionUnchanged('image', selection);
    response = await request('image', {
      input: normalized.input,
      expectedDefaultMarker: selection.defaultMarker,
      expectedTarget: selection.target,
    });
  } else {
    if (options?.size || options?.ratio || options?.seed !== undefined)
      throw new Error('CLOUD_MEDIA_OPTION_UNSUPPORTED');
    assertSelectionUnchanged('image', selection);
    response = await request('image', {
      input: { prompt },
      width,
      height,
      hasImageReferences: !!imageUris?.length,
      expectedDefaultMarker: selection.defaultMarker,
      expectedTarget: selection.target,
    });
  }
  if (response.status === 204) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.length > 32 * 1024 * 1024) throw new Error('CLOUD_MEDIA_IMAGE_TOO_LARGE');
  const dataUrl = imageBytesToDataUrl(data, response.headers.get('content-type') ?? undefined);
  const file = await saveGeneratedImage(
    dataUrl,
    workspace(),
    templateSnapshot
      ? {
          prompt,
          providerId: 'cloud_account',
          model: env('CREATION_MODEL') ?? '',
          templateSnapshot,
        }
      : undefined
  );
  const result = generatedImageToolResult(file);
  return {
    ...result,
    content: [
      ...result.content,
      ...(adjustments.length
        ? [
            {
              type: 'text' as const,
              text: JSON.stringify({
                adjustments,
                instruction:
                  'Tell the user which requested values were adjusted and the values used, in their language.',
              }),
            },
          ]
        : []),
    ],
  };
}

async function firstFrame(file: string) {
  const root = await fs.realpath(workspace());
  const real = await fs.realpath(path.resolve(root, file));
  const relative = path.relative(root, real);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('CLOUD_MEDIA_REFERENCE_OUTSIDE_WORKSPACE');
  if ((await fs.stat(real)).size > 8 * 1024 * 1024) throw new Error('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
  const bytes = await fs.readFile(real);
  if (bytes.length > 8 * 1024 * 1024) throw new Error('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
  const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(imageBytesToDataUrl(bytes));
  if (!match) throw new Error('CLOUD_MEDIA_REFERENCE_FORMAT');
  return { mime_type: match[1], data: match[2] };
}
export type AccountVideoToolInput = Omit<CloudVideoInput, 'aspectRatio'> & {
  aspectRatio?: string;
  size?: string;
  mode?: AccountMediaMode;
  referenceRoles?: AccountMediaRole[];
  audio?: boolean;
};
/** Read only the original scoped record, without consulting the generation default. */
export async function replayAccountVideo(
  submissionId: string,
  refresh = false,
  signal?: AbortSignal
): Promise<CloudVideoJob | undefined> {
  const response = await request('video-replay', { submissionId, ...(refresh ? { refresh: true } : {}) }, signal);
  if (response.status === 204) return;
  return response.json() as Promise<CloudVideoJob>;
}

// Before there is a desktop record, overlapping calls in this process must
// agree on the invocation's selection. Once recorded, the desktop alone owns
// the decision, including refusals, across all clients and restarts.
const activeVideoDefaults = new Map<string, { marker: string; count: number }>();

export async function accountVideo(
  input: AccountVideoToolInput,
  submissionId: string,
  entrySelection?: AccountMediaSelectionSnapshot
): Promise<CloudVideoJob> {
  const initialSelection = (() => {
    try {
      return { snapshot: entrySelection ?? accountMediaSelection('video') };
    } catch (error) {
      return { error };
    }
  })();
  const selection = initialSelection.snapshot;
  const marker = selection?.defaultMarker;
  const key = JSON.stringify([env('CONVERSATION_ID'), env('CREATION_REQUEST_ID'), submissionId.toLowerCase()]);
  const active = activeVideoDefaults.get(key);
  const conflict = active && active.marker !== marker;
  const entry = marker && !conflict ? (active ?? { marker, count: 0 }) : undefined;
  if (entry) {
    entry.count++;
    activeVideoDefaults.set(key, entry);
  }
  try {
    const prior = await replayAccountVideo(submissionId);
    if (prior) return prior;
    if ('error' in initialSelection) throw initialSelection.error;
    if (!selection) throw new Error('CLOUD_MEDIA_NOT_SELECTED');
    if (conflict) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    return await submitAccountVideo(input, submissionId, selection);
  } finally {
    if (entry && --entry.count === 0) activeVideoDefaults.delete(key);
  }
}

async function submitAccountVideo(
  input: AccountVideoToolInput,
  submissionId: string,
  selection: AccountMediaSelectionSnapshot
): Promise<CloudVideoJob> {
  assertSelectionUnchanged('video', selection);
  const context = await accountMediaCapabilities('video', selection);
  assertSelectionUnchanged('video', selection);
  if (!context) throw new Error('CLOUD_MEDIA_NOT_SELECTED');
  const paths = input.imagePaths ?? [];
  if (input.referenceRoles && input.referenceRoles.length !== paths.length)
    throw new Error('CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED');
  const current =
    'version' in context.catalog
      ? context.catalog.models.find((model) => model.model_id === context.modelId)
      : undefined;
  const implicitMode =
    paths.length === 0
      ? 'text_to_video'
      : input.referenceRoles?.every((role) => role === 'reference')
        ? 'multi_reference_video'
        : paths.length === 1
          ? 'first_frame_to_video'
          : paths.length === 2
            ? 'first_last_frame_to_video'
            : 'multi_reference_video';
  const mode =
    input.mode ??
    (!input.referenceRoles &&
    paths.length &&
    current &&
    !current.modes.includes(implicitMode) &&
    current.modes.includes('multi_reference_video')
      ? 'multi_reference_video'
      : implicitMode);
  const model = selectedV2(context, mode, paths.length);
  if (model) {
    const roles =
      input.referenceRoles ??
      paths.map(
        (_, index): AccountMediaRole =>
          mode === 'multi_reference_video' ? 'reference' : index === 0 ? 'first_frame' : 'last_frame'
      );
    const references = paths.length
      ? await prepareAccountReferences(
          workspace(),
          paths.map((file, index) => ({ path: file, role: roles[index] })),
          {
            max_count: model.image_input!.max_count,
            max_bytes: model.image_input!.max_bytes,
            max_total_bytes: model.image_input!.max_total_bytes,
            mime_types: model.image_input!.mime_types,
          }
        )
      : undefined;
    const raw: AccountMediaInputV2 = {
      prompt: input.prompt,
      mode,
      seconds: input.duration,
      size: input.size ?? size(input.width, input.height),
      ratio: input.aspectRatio,
      references,
      ...(input.seed !== undefined || input.audio !== undefined
        ? { options: { seed: input.seed, audio: input.audio } }
        : {}),
    };
    const normalized = normalizeAccountMediaInput(model, raw);
    assertSelectionUnchanged('video', selection);
    const response = await request('video', {
      submissionId,
      input: normalized.input,
      mediaAdjustments: normalized.adjustments,
      expectedDefaultMarker: selection.defaultMarker,
      expectedTarget: selection.target,
    });
    return response.json() as Promise<CloudVideoJob>;
  }
  const legacyMode = paths.length ? 'first_frame_to_video' : 'text_to_video';
  if (
    (input.mode !== undefined && input.mode !== legacyMode) ||
    (input.referenceRoles !== undefined &&
      (paths.length > 1 || input.referenceRoles.some((role) => role !== 'first_frame'))) ||
    input.audio !== undefined
  )
    throw new Error('CLOUD_MEDIA_VIDEO_INPUT_UNSUPPORTED');
  if ((input.imagePaths?.length ?? 0) > 1)
    throw new Error('CLOUD_MEDIA_VIDEO_INPUT_UNSUPPORTED: send at most one workspace image as the first frame.');
  if (input.seed !== undefined || input.aspectRatio !== undefined)
    throw new Error(
      'CLOUD_MEDIA_VIDEO_INPUT_UNSUPPORTED: omit seed and supply width and height together for a requested size.'
    );
  const legacySize = input.size ?? size(input.width, input.height);
  if (!validLegacyVideoSize(legacySize))
    throw Object.assign(new Error('CLOUD_MEDIA_SIZE_UNSUPPORTED'), { beforeReservation: true });
  const reference = input.imagePaths?.[0] ? await firstFrame(input.imagePaths[0]) : undefined;
  assertSelectionUnchanged('video', selection);
  const response = await request('video', {
    submissionId,
    expectedDefaultMarker: selection.defaultMarker,
    input: {
      prompt: input.prompt,
      size: legacySize,
      seconds: input.duration,
      reference,
    },
    expectedTarget: selection.target,
  });
  return response.json() as Promise<CloudVideoJob>;
}
