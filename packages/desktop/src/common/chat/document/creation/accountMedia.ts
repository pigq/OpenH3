import { z } from 'zod';

const identifier = z.string().min(1).max(256);
/** Opaque selections and a credential-free index for rebuilding recovery tools. */
export const accountMediaDefaultMarkers = z
  .object({
    image: z.string().uuid().optional(),
    video: z.string().uuid().optional(),
    recoverableVideoConversations: z.array(identifier).optional(),
  })
  .strict();
const accountMediaModel = z.object({
  model_id: identifier,
  display_name: z.string().min(1).max(256),
  kind: z.enum(['image', 'video']),
  capabilities: z.array(z.enum(['text-to-image', 'text-to-video', 'image-to-video'])).min(1),
});

export const accountMediaCatalog = z.object({
  account_id: identifier,
  account_key: identifier,
  models: z.array(accountMediaModel).max(2048),
});
export type AccountMediaCatalog = z.infer<typeof accountMediaCatalog>;

export const ACCOUNT_MEDIA_BUDGET = {
  image: { max_count: 4, max_bytes: 4 * 1024 * 1024, max_total_bytes: 16 * 1024 * 1024, body_bytes: 24 * 1024 * 1024 },
  video: { max_count: 9, max_bytes: 4 * 1024 * 1024, max_total_bytes: 24 * 1024 * 1024, body_bytes: 32 * 1024 * 1024 },
} as const;
export const accountMediaMode = z.enum([
  'text_to_image',
  'image_edit',
  'text_to_video',
  'first_frame_to_video',
  'first_last_frame_to_video',
  'multi_reference_video',
]);
export const accountMediaRole = z.enum(['first_frame', 'last_frame', 'reference']);
const publicLabel = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim() === value && !/\p{Cc}/u.test(value) && new TextEncoder().encode(value).length <= 256);
const modesFor = (kind: 'image' | 'video') =>
  kind === 'image'
    ? ['text_to_image', 'image_edit']
    : ['text_to_video', 'first_frame_to_video', 'first_last_frame_to_video', 'multi_reference_video'];
const knownModes = z
  .array(z.unknown())
  .max(128)
  .transform(
    (values) =>
      [...new Set(values.filter((value) => accountMediaMode.safeParse(value).success))] as z.infer<
        typeof accountMediaMode
      >[]
  );
const stringOptions = z
  .array(publicLabel)
  .max(128)
  .default([])
  .transform((values) => [...new Set(values)]);
const imageInput = z.object({
  max_count: z.number().int().nonnegative().max(2048),
  max_bytes: z.number().int().positive().safe(),
  max_total_bytes: z.number().int().positive().safe(),
  mime_types: z
    .array(z.string().max(128))
    .max(64)
    .transform((values) => [
      ...new Set(values.filter((value) => ['image/png', 'image/jpeg', 'image/webp'].includes(value))),
    ]),
  roles: z
    .array(z.string().max(64))
    .max(32)
    .transform(
      (values) =>
        [...new Set(values.filter((value) => accountMediaRole.safeParse(value).success))] as z.infer<
          typeof accountMediaRole
        >[]
    ),
});
const duration = z
  .object({
    default_seconds: z.number().int().positive().max(3600),
    min_seconds: z.number().int().positive().max(3600),
    max_seconds: z.number().int().positive().max(3600),
    options_seconds: z.array(z.number().int().positive().max(3600)).max(128).optional(),
  })
  .refine(
    (value) =>
      value.min_seconds <= value.default_seconds &&
      value.default_seconds <= value.max_seconds &&
      (!value.options_seconds ||
        (value.options_seconds.length > 0 &&
          new Set(value.options_seconds).size === value.options_seconds.length &&
          value.options_seconds.includes(value.default_seconds) &&
          value.options_seconds.every((n) => n >= value.min_seconds && n <= value.max_seconds)))
  );
const accountMediaPrice = z.object({
  unit: z.enum(['image', 'second', 'request']),
  usd: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
  from: z.boolean().optional(),
});
/** Current-group display hint supplied by the gateway; final charges are settled by the gateway. */
export type AccountMediaPrice = z.infer<typeof accountMediaPrice>;
const modelV2 = z
  .object({
    model_id: publicLabel,
    display_name: publicLabel,
    kind: z.enum(['image', 'video']),
    modes: knownModes,
    image_input: z
      .unknown()
      .optional()
      .transform((value) => {
        const parsed = imageInput.safeParse(value);
        return parsed.success ? parsed.data : undefined;
      }),
    sizes: stringOptions,
    ratios: stringOptions,
    duration: duration.optional(),
    price: z
      .unknown()
      .optional()
      .transform((value) => {
        const parsed = accountMediaPrice.safeParse(value);
        return parsed.success ? parsed.data : undefined;
      }),
    features: z
      .unknown()
      .optional()
      .transform((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
        const known: { seed?: boolean; audio?: boolean; input_video?: boolean; input_audio?: boolean } = {};
        const fields = value as Record<string, unknown>;
        for (const key of ['seed', 'audio', 'input_video', 'input_audio'] as const)
          if (typeof fields[key] === 'boolean') known[key] = fields[key];
        return known;
      }),
  })
  .transform((value) => {
    const { price, ...publicModel } = value;
    const budget = ACCOUNT_MEDIA_BUDGET[value.kind];
    const refs = value.image_input;
    const modes = value.modes.filter((mode) => {
      if (!modesFor(value.kind).includes(mode)) return false;
      if (mode.startsWith('text_')) return true;
      if (!refs || !refs.mime_types.length) return false;
      return mode === 'first_last_frame_to_video'
        ? refs.max_count >= 2 && refs.roles.includes('first_frame') && refs.roles.includes('last_frame')
        : refs.max_count > 0 && refs.roles.includes(mode === 'first_frame_to_video' ? 'first_frame' : 'reference');
    });
    return {
      ...publicModel,
      ...(price ? { price } : {}),
      modes,
      duration: value.kind === 'video' ? value.duration : undefined,
      ...(refs
        ? {
            image_input: {
              ...refs,
              max_count: Math.min(refs.max_count, budget.max_count),
              max_bytes: Math.min(refs.max_bytes, budget.max_bytes),
              max_total_bytes: Math.min(refs.max_total_bytes, budget.max_total_bytes),
            },
          }
        : {}),
    };
  })
  .refine((value) => value.modes.length > 0);
export type AccountMediaModelV2 = z.infer<typeof modelV2>;

/** Unknown extensions and invalid individual models never poison valid siblings. */
export const accountMediaCatalogV2 = z
  .object({
    version: z.literal(2),
    account_id: publicLabel,
    account_key: publicLabel,
    models: z.array(z.unknown()).max(2048),
  })
  .transform((value) => {
    const counts = new Map<string, number>();
    for (const raw of value.models) {
      if (raw && typeof raw === 'object' && 'model_id' in raw && typeof raw.model_id === 'string')
        counts.set(raw.model_id, (counts.get(raw.model_id) ?? 0) + 1);
    }
    const models: AccountMediaModelV2[] = [];
    for (const raw of value.models) {
      const parsed = modelV2.safeParse(raw);
      if (parsed.success && counts.get(parsed.data.model_id) === 1) models.push(parsed.data);
    }
    return { ...value, models };
  });
export type AccountMediaCatalogV2 = z.infer<typeof accountMediaCatalogV2>;
export type AccountMediaCatalogAny = AccountMediaCatalog | AccountMediaCatalogV2;
export type AccountMediaMode = z.infer<typeof accountMediaMode>;
export type AccountMediaRole = z.infer<typeof accountMediaRole>;
export type AccountMediaReference = {
  mime_type: 'image/png' | 'image/jpeg' | 'image/webp';
  data: string;
  role: AccountMediaRole;
};
export type AccountMediaInputV2 = {
  prompt: string;
  mode: AccountMediaMode;
  size?: string;
  ratio?: string;
  seconds?: number;
  references?: AccountMediaReference[];
  options?: { seed?: number; audio?: boolean };
};
export type AccountMediaAdjustment = {
  field: 'seconds' | 'size' | 'ratio';
  requested: number | string;
  used: number | string;
};

function closest<T>(values: T[], score: (value: T) => number): T {
  return values.reduce((best, value) => (score(value) < score(best) ? value : best));
}
function ratioNumber(value: string) {
  const match = /^([1-9]\d{0,4}):([1-9]\d{0,4})$/.exec(value);
  return match ? Number(match[1]) / Number(match[2]) : undefined;
}
type Resolution = { family: 'pixels'; width: number; height: number } | { family: 'p' | 'k'; value: number };
function resolution(value: string): Resolution | undefined {
  const pixels = /^([1-9]\d*)x([1-9]\d*)$/i.exec(value);
  if (pixels) {
    const width = Number(pixels[1]);
    const height = Number(pixels[2]);
    return Number.isSafeInteger(width * height) ? { family: 'pixels', width, height } : undefined;
  }
  const tier = /^([1-9]\d*(?:\.\d+)?)(p|k)$/i.exec(value);
  if (!tier) return undefined;
  const amount = Number(tier[1]);
  return Number.isFinite(amount) && amount <= Number.MAX_SAFE_INTEGER
    ? { family: tier[2].toLowerCase() as 'p' | 'k', value: amount }
    : undefined;
}
function nearestSize(requested: string, sizes: string[]): string | undefined {
  const target = resolution(requested);
  if (!target) return undefined;
  // Labels from different families do not prove equivalent pixel dimensions.
  const choices = sizes.flatMap((value) => {
    const parsed = resolution(value);
    return parsed && parsed.family === target.family ? [{ value, parsed }] : [];
  });
  if (!choices.length) return undefined;
  return closest(choices, ({ parsed }) => {
    if (target.family === 'pixels' && parsed.family === 'pixels')
      return (
        Math.abs(Math.log(parsed.width / parsed.height / (target.width / target.height))) * 10 +
        Math.abs(Math.log((parsed.width * parsed.height) / (target.width * target.height)))
      );
    return target.family !== 'pixels' && parsed.family !== 'pixels' ? Math.abs(parsed.value - target.value) : Infinity;
  }).value;
}

/** Resolve a request within the selected model; references and model identity never change. */
export function normalizeAccountMediaInput(
  model: AccountMediaModelV2,
  raw: AccountMediaInputV2
): { input: AccountMediaInputV2; adjustments: AccountMediaAdjustment[] } {
  const reject = (code: string): never => {
    throw new Error(code);
  };
  if (!model.modes.includes(raw.mode)) reject('CLOUD_MEDIA_CAPABILITY_UNSUPPORTED');
  const input = { ...raw };
  const adjustments: AccountMediaAdjustment[] = [];
  const refs = input.references ?? [];
  const count = refs.length;
  if (input.mode.startsWith('text_') && count) reject('CLOUD_MEDIA_CAPABILITY_UNSUPPORTED');
  if (input.mode === 'first_frame_to_video' && (count !== 1 || refs[0].role !== 'first_frame'))
    reject('CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED');
  if (
    input.mode === 'first_last_frame_to_video' &&
    (count !== 2 || refs[0].role !== 'first_frame' || refs[1].role !== 'last_frame')
  )
    reject('CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED');
  if (
    ['image_edit', 'multi_reference_video'].includes(input.mode) &&
    (!count || refs.some((ref) => ref.role !== 'reference'))
  )
    reject('CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED');
  if (count) {
    const limits = model.image_input;
    if (!limits || count > limits.max_count) reject('CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED');
    if (refs.some((ref) => !limits.roles.includes(ref.role))) reject('CLOUD_MEDIA_CAPABILITY_UNSUPPORTED');
    if (refs.some((ref) => !limits.mime_types.includes(ref.mime_type)))
      reject('CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED');
  }
  if (
    input.options?.seed !== undefined &&
    (!model.features?.seed ||
      !Number.isSafeInteger(input.options.seed) ||
      input.options.seed < 0 ||
      input.options.seed > 2147483647)
  )
    reject('CLOUD_MEDIA_OPTION_UNSUPPORTED');
  if (input.options?.audio !== undefined && !model.features?.audio) reject('CLOUD_MEDIA_OPTION_UNSUPPORTED');
  if (model.kind === 'image' && input.seconds !== undefined) reject('CLOUD_MEDIA_OPTION_UNSUPPORTED');
  if (model.duration && input.seconds === undefined) input.seconds = model.duration.default_seconds;
  if (input.seconds !== undefined) {
    const d = model.duration;
    if (!d || !Number.isFinite(input.seconds)) reject('CLOUD_MEDIA_DURATION_UNSUPPORTED');
    const used = d.options_seconds?.length
      ? closest(
          [...d.options_seconds].sort((a, b) => a - b),
          (n) => Math.abs(n - input.seconds!)
        )
      : Math.max(d.min_seconds, Math.min(d.max_seconds, Math.round(input.seconds)));
    if (used !== input.seconds) adjustments.push({ field: 'seconds', requested: input.seconds, used });
    input.seconds = used;
  }
  if (input.size !== undefined && !model.sizes.includes(input.size)) {
    const used = nearestSize(input.size, model.sizes);
    if (!used) reject('CLOUD_MEDIA_SIZE_UNSUPPORTED');
    adjustments.push({ field: 'size', requested: input.size, used });
    input.size = used;
  }
  if (input.ratio !== undefined && !model.ratios.includes(input.ratio)) {
    const requested = ratioNumber(input.ratio);
    const choices = model.ratios.filter((value) => ratioNumber(value) !== undefined);
    if (requested === undefined || !choices.length) reject('CLOUD_MEDIA_RATIO_UNSUPPORTED');
    const used = closest(choices, (value) => Math.abs(ratioNumber(value)! - requested));
    adjustments.push({ field: 'ratio', requested: input.ratio, used });
    input.ratio = used;
  }
  if (input.size && input.ratio && ratioNumber(input.ratio)) {
    const dims = resolution(input.size);
    const ratio = ratioNumber(input.ratio)!;
    if (dims?.family === 'pixels' && Math.abs(Math.log(dims.width / dims.height / ratio)) > 0.03) {
      const choices = model.sizes.flatMap((value) => {
        const pair = resolution(value);
        return pair?.family === 'pixels' && Math.abs(Math.log(pair.width / pair.height / ratio)) <= 0.03
          ? [{ value, area: pair.width * pair.height }]
          : [];
      });
      if (!choices.length) reject('CLOUD_MEDIA_SIZE_UNSUPPORTED');
      const area = dims.width * dims.height;
      const used = closest(choices, (choice) => Math.abs(Math.log(choice.area / area))).value;
      const prior = adjustments.find((adjustment) => adjustment.field === 'size');
      if (prior) prior.used = used;
      else adjustments.push({ field: 'size', requested: input.size, used });
      input.size = used;
    }
  }
  return { input, adjustments };
}
/** accountId here is the opaque issuer/owner/subject key supplied by the native media catalog. */
export type AccountMediaRef = { accountId: string; modelId: string };
export type AccountMediaDefaults = Partial<Record<'image' | 'video', AccountMediaRef>>;

/** Bind saved picker choices to the cloud identity, even if another account lists the same model. */
export function accountMediaId(accountId: string, modelId: string): string {
  return 'account-media:' + JSON.stringify([accountId, modelId]);
}

export function accountMediaRef(id: string | undefined): AccountMediaRef | undefined {
  if (!id?.startsWith('account-media:')) return undefined;
  try {
    const [accountId, modelId] = z.tuple([identifier, identifier]).parse(JSON.parse(id.slice('account-media:'.length)));
    return { accountId, modelId };
  } catch {
    return undefined;
  }
}
