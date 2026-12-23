import type http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { VideoSubmissionNotice } from './videoSubmission';
import { generationSchema, mediaKind, mediaTarget } from './accountMediaBroker';
import type { CloudVideoService } from './CloudVideoService';
import type { AccountMediaAdjustment } from '@/common/chat/document/creation/accountMedia';
import { ACCOUNT_MEDIA_BUDGET } from '@/common/chat/document/creation/accountMedia';

const scope = z.object({ requestId: z.string().uuid().optional(), conversationId: z.string().min(1).max(256) });
const bind = mediaTarget.extend({ ...scope.shape, requestId: z.string().uuid(), kind: mediaKind }).strict();
const preference = z.union([
  mediaTarget.extend({ kind: mediaKind }).strict(),
  z.object({ kind: mediaKind, modelId: z.null() }).strict(),
]);
type Json = (response: http.ServerResponse, status: number, data: unknown) => void;

/** Account defaults and immutable creation bindings can only be selected in the desktop UI. */
export async function accountMediaRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
  service: CloudVideoService,
  uiAuthorized: boolean,
  json: Json
) {
  if (!path.startsWith('/api/cloud-video/account-')) return false;
  try {
    return await handleAccountRoute(req, res, path, service, uiAuthorized, json);
  } catch (error) {
    if (!(error instanceof VideoSubmissionNotice)) throw error;
    // A reservation is known. Never represent it as a replay miss (204).
    json(res, 409, { error: error.message, ...error.details });
    return true;
  }
}

async function handleAccountRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
  service: CloudVideoService,
  uiAuthorized: boolean,
  json: Json
) {
  const route = path.slice('/api/cloud-video/account-'.length);
  if (route === 'bind' || route === 'default') {
    if (!uiAuthorized) {
      json(res, 403, { error: 'CLOUD_VIDEO_UI_AUTH_REQUIRED' });
      return true;
    }
    if (req.method === 'GET' && route === 'default') {
      json(res, 200, service.accountDefaults());
      return true;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return true;
    }
    const data = await readBody(req, 4096);
    if (route === 'bind') {
      const v = bind.parse(data);
      service.bindAccount(v.kind, { accountId: v.accountId, modelId: v.modelId }, v.requestId, v.conversationId);
    } else {
      const v = preference.parse(data);
      service.setAccountDefault(v.kind, 'accountId' in v ? { accountId: v.accountId, modelId: v.modelId } : null);
    }
    json(res, 200, { ok: true });
    return true;
  }
  if (route === 'context' && req.method === 'POST') {
    const input = scope
      .extend({
        kind: mediaKind,
        required: z.boolean().optional(),
        expectedDefaultMarker: z.string().uuid().optional(),
      })
      .strict()
      .parse(await readBody(req, 4096));
    const selection = { requestId: input.requestId, conversationId: input.conversationId };
    service.assertAccountDefaultMarker(input.kind, selection, input.expectedDefaultMarker);
    const selected = service.accountSelection(input.kind, selection);
    if (!selected && !input.required && !input.requestId) {
      res.writeHead(204).end();
      return true;
    }
    const runtime = {
      conversationId: input.conversationId,
      userId: String(req.headers['x-openh3-user-id'] ?? ''),
      token: String(req.headers['x-openh3-runtime-token'] ?? ''),
    };
    const target = await service.resolveAccount(input.kind, selection, runtime, input.expectedDefaultMarker);
    const catalog = await service.accountBroker.catalog(target);
    service.assertAccountDefaultMarker(input.kind, selection, input.expectedDefaultMarker);
    if (selected !== service.accountSelection(input.kind, selection)) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    json(res, 200, { catalog, modelId: target.modelId });
    return true;
  }
  if (route === 'video-replay' && req.method === 'POST') {
    const input = scope
      .extend({ submissionId: z.string().uuid(), required: z.boolean().optional(), refresh: z.boolean().optional() })
      .strict()
      .parse(await readBody(req, 4096));
    const job = await service.recoverVideo(
      { requestId: input.requestId, conversationId: input.conversationId },
      {
        conversationId: input.conversationId,
        userId: String(req.headers['x-openh3-user-id'] ?? ''),
        token: String(req.headers['x-openh3-runtime-token'] ?? ''),
      },
      input.submissionId,
      input.refresh,
      () => res.destroyed
    );
    if (res.destroyed) return true;
    if (job) json(res, 200, job);
    else res.writeHead(204).end();
    return true;
  }
  if (req.method !== 'POST' || !['image', 'video'].includes(route)) {
    json(res, 404, { error: 'NOT_FOUND' });
    return true;
  }
  const input = scope
    .extend({
      input: generationSchema,
      submissionId: z.string().uuid().optional(),
      required: z.boolean().optional(),
      hasImageReferences: z.boolean().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      expectedTarget: mediaTarget.optional(),
      expectedDefaultMarker: z.string().uuid().optional(),
      mediaAdjustments: z
        .array(
          z
            .object({
              field: z.enum(['seconds', 'size', 'ratio']),
              requested: z.union([z.number().finite(), z.string().min(1).max(256)]),
              used: z.union([z.number().finite(), z.string().min(1).max(256)]),
            })
            .strict()
        )
        .max(3)
        .optional(),
    })
    .strict()
    .parse(await readBody(req, ACCOUNT_MEDIA_BUDGET[route as 'image' | 'video'].body_bytes));
  const runtime = {
    conversationId: input.conversationId,
    userId: typeof req.headers['x-openh3-user-id'] === 'string' ? req.headers['x-openh3-user-id'] : '',
    token: typeof req.headers['x-openh3-runtime-token'] === 'string' ? req.headers['x-openh3-runtime-token'] : '',
  };
  const selection = { requestId: input.requestId, conversationId: input.conversationId };
  if (route === 'image') {
    const selected = service.accountSelection('image', selection);
    const assertSelection = () => {
      service.assertAccountDefaultMarker('image', selection, input.expectedDefaultMarker);
      if (selected !== service.accountSelection('image', selection)) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    };
    assertSelection();
    if (
      input.expectedTarget &&
      (!selected ||
        input.expectedTarget.accountId !== selected.accountId ||
        input.expectedTarget.modelId !== selected.modelId)
    )
      throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    if (!selected && !input.required && !input.requestId) {
      res.writeHead(204).end();
      return true;
    }
    if (
      (!input.input.mode && (input.hasImageReferences || input.input.references?.length)) ||
      input.input.seconds !== undefined ||
      input.input.reference
    )
      throw new Error('CLOUD_MEDIA_IMAGE_INPUT_UNSUPPORTED');
    if ((input.width === undefined) !== (input.height === undefined)) throw new Error('CLOUD_MEDIA_SIZE_PAIR_REQUIRED');
    const target = await service.resolveAccount('image', selection, runtime, input.expectedDefaultMarker);
    if (
      (input.input.mode || input.expectedTarget) &&
      (!input.expectedTarget ||
        input.expectedTarget.accountId !== target.accountId ||
        input.expectedTarget.modelId !== target.modelId)
    )
      throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    assertSelection();
    const response = await service.accountBroker.image(
      target,
      {
        ...input.input,
        size: input.width && input.height ? `${input.width}x${input.height}` : input.input.size,
      },
      assertSelection
    );
    const mime = response.headers.get('content-type')?.split(';')[0].trim();
    if (!response.body || !mime || !['image/png', 'image/jpeg', 'image/webp'].includes(mime))
      throw new Error('CLOUD_MEDIA_RESPONSE_INVALID');
    res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' });
    try {
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), res);
    } catch {
      res.destroy();
    }
  } else {
    if (!input.submissionId) throw new Error('CLOUD_MEDIA_SUBMISSION_ID_REQUIRED');
    const job = await service.submitAccount(
      selection,
      runtime,
      input.submissionId,
      input.input,
      input.expectedTarget,
      input.mediaAdjustments as AccountMediaAdjustment[] | undefined,
      input.expectedDefaultMarker
    );
    json(res, 202, job);
  }
  return true;
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > maxBytes) throw new Error('CLOUD_MEDIA_INPUT_TOO_LARGE');
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
