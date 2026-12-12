import { z } from 'zod';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { validLegacyVideoSize, VideoSubmissionNotice, withdrawalReason } from './videoSubmission';
import { verifiedLoopbackFetch } from './accountMediaChannel';
import type { RemoteVideoJob } from '@/common/chat/document/creation/cloudVideo';
import {
  accountMediaId,
  accountMediaCatalog,
  accountMediaCatalogV2,
  accountMediaMode,
  accountMediaRole,
  normalizeAccountMediaInput,
  ACCOUNT_MEDIA_BUDGET,
  type AccountMediaCatalogAny,
  type AccountMediaInputV2,
} from '@/common/chat/document/creation/accountMedia';
import { decodeImageDataUrl } from '@/common/chat/document/creation/imagesApi';

export const mediaKind = z.enum(['image', 'video']);
export const mediaTarget = z
  .object({
    accountId: z.string().min(1).max(256),
    modelId: z.string().min(1).max(256),
  })
  .strict();
export type MediaTarget = z.infer<typeof mediaTarget>;
export type MediaKind = z.infer<typeof mediaKind>;
export type BoundMediaTarget = MediaTarget & { binding: string };
export type MediaRuntime = { conversationId: string; userId: string; token: string };
export type MediaCore = { port: number; capability: string };
export const frameSchema = z
  .object({
    mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    data: z
      .string()
      .min(4)
      .max(Math.ceil((8 * 1024 * 1024) / 3) * 4),
  })
  .strict();
export const generationSchema = z
  .object({
    prompt: z.string().trim().min(1).max(32000),
    size: z.string().min(1).max(256).optional(),
    seconds: z.number().int().positive().max(3600).optional(),
    reference: frameSchema.optional(),
    mode: accountMediaMode.optional(),
    ratio: z.string().min(1).max(32).optional(),
    references: z
      .array(
        frameSchema
          .extend({
            data: z
              .string()
              .min(4)
              .max(Math.ceil((4 * 1024 * 1024) / 3) * 4),
            role: accountMediaRole,
          })
          .strict()
      )
      .max(9)
      .optional(),
    options: z
      .object({ seed: z.number().int().min(0).max(2147483647).optional(), audio: z.boolean().optional() })
      .strict()
      .optional(),
  })
  .strict();
export type AccountGeneration = z.infer<typeof generationSchema>;

/** Validate legacy inputs before reserving a durable submission identity. */
export function validateLegacyAccountInput(input: AccountGeneration): void {
  if (
    input.references !== undefined ||
    input.ratio !== undefined ||
    input.options !== undefined ||
    !validLegacyVideoSize(input.size)
  )
    throw new Error('CLOUD_MEDIA_CAPABILITY_UNSUPPORTED');
}
const receipt = z.object({
  job_id: z.string().min(1),
  status: z.enum(['queued', 'in_progress', 'completed', 'failed']),
});

async function result(response: Response): Promise<unknown> {
  const value = (await response.json()) as { success?: boolean; data?: unknown };
  if (value.success !== true) throw new Error('CLOUD_MEDIA_RESPONSE_INVALID');
  return value.data;
}

/** Native media operations only. This process never receives a gateway key or the account-control capability. */
export class AccountMediaBroker {
  constructor(
    private readonly context: () => MediaCore | undefined,
    private readonly fetcher?: typeof fetch
  ) {}

  private config(): MediaCore {
    const ctx = this.context();
    if (!ctx) throw new Error('CLOUD_MEDIA_CORE_UNAVAILABLE');
    return ctx;
  }

  private fetchCore(
    ctx: MediaCore,
    route: string,
    headers: Headers,
    signal: AbortSignal,
    body?: string,
    beforeWrite?: () => void
  ) {
    if (this.fetcher) {
      beforeWrite?.();
      return this.fetcher(`http://127.0.0.1:${ctx.port}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body,
        signal,
        redirect: 'error',
      });
    }
    return verifiedLoopbackFetch(
      ctx.port,
      '/api/cloud-account/media/challenge?nonce=',
      (nonce, signature, socket) => {
        // Core signs the observed TCP ports. A reply relayed from a different
        // connection or from a restarted listener cannot authorize this one.
        const expected = createHmac('sha256', ctx.capability)
          .update(['openh3:media:core:v1', nonce, socket.remotePort, socket.localPort].join('\0'))
          .digest();
        return signature.length === expected.length && timingSafeEqual(signature, expected);
      },
      route,
      Object.fromEntries(headers),
      body,
      signal,
      beforeWrite
    );
  }

  async verify(runtime: MediaRuntime): Promise<void> {
    if (runtime.userId !== 'system_default_user' || !runtime.token || !runtime.conversationId)
      throw new Error('CLOUD_MEDIA_RUNTIME_REQUIRED');
    const response = await this.fetchCore(
      this.config(),
      '/api/runtime/conversations/verify',
      new Headers({
        'x-openh3-user-id': runtime.userId,
        'x-openh3-conversation-id': runtime.conversationId,
        'x-openh3-runtime-token': runtime.token,
      }),
      AbortSignal.timeout(5000)
    );
    if (response.body) await response.body.cancel();
    if (response.status !== 204) throw new Error('CLOUD_MEDIA_RUNTIME_REQUIRED');
  }

  private async call(path: string, body?: object, beforeSend?: () => void): Promise<Response> {
    const ctx = this.config();
    const headers = new Headers({ 'x-openh3-cloud-capability': ctx.capability });
    if (body) {
      const bootstrap = await this.fetchCore(ctx, '/health', new Headers(), AbortSignal.timeout(5000));
      const csrf = bootstrap.headers
        .getSetCookie()
        .map((v) => /^aionui-csrf-token=([a-f0-9]{64})(?:;|$)/.exec(v)?.[1])
        .find(Boolean);
      await bootstrap.body?.cancel();
      if (!bootstrap.ok || !csrf) throw new Error('CLOUD_MEDIA_CORE_UNAVAILABLE');
      headers.set('cookie', `aionui-csrf-token=${csrf}`);
      headers.set('x-csrf-token', csrf);
      headers.set('content-type', 'application/json');
    }
    const response = await this.fetchCore(
      ctx,
      '/api/cloud-account/' + path,
      headers,
      AbortSignal.timeout(300000),
      body ? JSON.stringify(body) : undefined,
      beforeSend
    );
    if (!response.ok) {
      if (path === 'media-models-v2' && [404, 405].includes(response.status)) {
        await response.body?.cancel();
        throw Object.assign(new Error('CLOUD_MEDIA_CATALOG_V2_UNAVAILABLE'), { status: response.status });
      }
      const error: unknown = await response.json().catch((): null => null);
      const e = error as { code?: unknown; error?: { code?: unknown } } | null;
      const code = e?.code ?? e?.error?.code;
      // Only the authenticated Core can attest that dispatch never started.
      if (path === 'media/video' && response.headers.get('x-openh3-video-submission') === 'not-sent') {
        const reason = withdrawalReason.safeParse(code).data ?? 'CLOUD_VIDEO_WITHDRAWN';
        throw new VideoSubmissionNotice({ state: 'not_sent', reason });
      }
      throw Object.assign(
        new Error(
          typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : `CLOUD_MEDIA_HTTP_${response.status}`
        ),
        { status: response.status }
      );
    }
    return response;
  }

  async resolve(
    target: MediaTarget,
    kind: MediaKind,
    conversationId: string,
    requestId?: string
  ): Promise<BoundMediaTarget> {
    await this.assertCreation(
      conversationId,
      requestId,
      kind,
      'cloud',
      accountMediaId(target.accountId, target.modelId)
    );
    const current = await this.session();
    if (current.account_key !== target.accountId) throw new Error('CLOUD_MEDIA_ACCOUNT_CHANGED');
    // Core admits the exact model, modality and references against the live catalog at submission.
    return { ...target, binding: current.binding };
  }
  /** Verify the live creation request without resolving a new model or account. */
  async assertCreation(
    conversationId: string,
    requestId: string | undefined,
    kind: MediaKind,
    source: 'cloud' | 'local',
    modelId: string
  ): Promise<void> {
    const conversation = await this.fetchCore(
      this.config(),
      '/api/conversations/' + encodeURIComponent(conversationId),
      new Headers(),
      AbortSignal.timeout(5000)
    );
    if (!conversation.ok) throw new Error('CLOUD_MEDIA_CONVERSATION_UNAVAILABLE');
    const data = z
      .object({
        id: z.string(),
        extra: z
          .object({
            creation_request: z
              .object({
                requestId: z.string(),
                kind: mediaKind,
                source: z.enum(['local', 'cloud']),
                id: z.string(),
              })
              .nullish(),
          })
          .passthrough(),
      })
      .parse(await result(conversation));
    const creation = data.extra.creation_request;
    if (
      data.id !== conversationId ||
      (requestId
        ? !creation ||
          creation.requestId !== requestId ||
          creation.source !== source ||
          creation.kind !== kind ||
          creation.id !== modelId
        : Boolean(creation))
    )
      throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
  }
  private async session() {
    return z
      .object({ account_id: z.string(), account_key: z.string().min(1), binding: z.string().min(1) })
      .parse(await result(await this.call('media/session')));
  }
  async assertAccount(target: BoundMediaTarget) {
    const current = await this.session();
    if (current.account_key !== target.accountId || current.binding !== target.binding)
      throw new Error('CLOUD_MEDIA_ACCOUNT_CHANGED');
  }

  async catalog(target: BoundMediaTarget): Promise<AccountMediaCatalogAny> {
    let catalog: AccountMediaCatalogAny;
    try {
      catalog = accountMediaCatalogV2.parse(await result(await this.call('media-models-v2')));
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'CLOUD_MEDIA_CATALOG_V2_UNAVAILABLE') throw error;
      catalog = accountMediaCatalog.parse(await result(await this.call('media-models')));
    }
    if (catalog.account_key !== target.accountId) throw new Error('CLOUD_MEDIA_ACCOUNT_CHANGED');
    await this.assertAccount(target);
    return catalog;
  }

  private async validated(
    target: BoundMediaTarget,
    kind: MediaKind,
    input: AccountGeneration
  ): Promise<AccountGeneration> {
    if (!input.mode) {
      validateLegacyAccountInput(input);
      return input;
    }
    if (input.reference !== undefined) throw new Error('CLOUD_MEDIA_INPUT_INVALID');
    const catalog = await this.catalog(target);
    if (!('version' in catalog)) throw new Error('CLOUD_MEDIA_CAPABILITY_UNSUPPORTED');
    const model = catalog.models.find((value) => value.model_id === target.modelId && value.kind === kind);
    if (!model) throw new Error('CLOUD_MEDIA_MODEL_UNAVAILABLE');
    const resolved = normalizeAccountMediaInput(model, input as AccountMediaInputV2);
    if (resolved.adjustments.length) throw new Error('CLOUD_MEDIA_CATALOG_CHANGED');
    const normalized = resolved.input;
    const budget = ACCOUNT_MEDIA_BUDGET[kind];
    let total = 0;
    for (const ref of normalized.references ?? []) {
      if (ref.data.length > Math.ceil(budget.max_bytes / 3) * 4) throw new Error('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
      const decoded = decodeImageDataUrl(`data:${ref.mime_type};base64,${ref.data}`);
      total += decoded.bytes.length;
      if (decoded.bytes.length > Math.min(budget.max_bytes, model.image_input?.max_bytes ?? 0))
        throw new Error('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
    }
    if (total > Math.min(budget.max_total_bytes, model.image_input?.max_total_bytes ?? budget.max_total_bytes))
      throw new Error('CLOUD_MEDIA_REFERENCE_TOO_LARGE');
    return normalized;
  }

  async image(target: BoundMediaTarget, input: AccountGeneration, beforeSend?: () => void) {
    const validated = await this.validated(target, 'image', input);
    return this.call('media/image', { ...validated, binding: target.binding, model: target.modelId }, beforeSend);
  }
  async video(target: BoundMediaTarget, input: AccountGeneration, beforeSend?: () => void): Promise<RemoteVideoJob> {
    const validated = await this.validated(target, 'video', input).catch((error: unknown) => {
      throw Object.assign(
        new Error(
          error instanceof Error && /^CLOUD_[A-Z0-9_]+$/.test(error.message)
            ? error.message
            : 'CLOUD_MEDIA_INPUT_INVALID'
        ),
        { status: 422 }
      );
    });
    const job = receipt.parse(
      await result(
        await this.call('media/video', { ...validated, binding: target.binding, model: target.modelId }, beforeSend)
      )
    );
    return { id: job.job_id, status: job.status };
  }
  async status(target: BoundMediaTarget, jobId: string): Promise<RemoteVideoJob> {
    const job = receipt.parse(
      await result(await this.call('media/video/status', { binding: target.binding, job_id: jobId }))
    );
    return { id: job.job_id, status: job.status };
  }
  download(target: BoundMediaTarget, jobId: string) {
    return this.call('media/video/content', { binding: target.binding, job_id: jobId });
  }
}
