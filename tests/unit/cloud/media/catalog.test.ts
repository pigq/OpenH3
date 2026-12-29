import { describe, expect, it } from 'vitest';
import {
  accountMediaCatalog,
  accountMediaCatalogV2,
  normalizeAccountMediaInput,
} from '@/common/chat/document/creation/accountMedia';

const model = {
  model_id: 'fixture',
  display_name: 'Fixture',
  kind: 'video',
  modes: ['text_to_video', 'first_last_frame_to_video'],
  image_input: {
    max_count: 9,
    max_bytes: 99999999,
    max_total_bytes: 99999999,
    mime_types: ['image/jpeg', 'future/image'],
    roles: ['first_frame', 'last_frame', 'future_role'],
  },
  sizes: ['1280x720', '720x1280'],
  ratios: ['16:9', '9:16'],
  duration: { default_seconds: 5, min_seconds: 4, max_seconds: 8, options_seconds: [4, 5, 8] },
  features: { seed: false, audio: true, future: true },
};
const catalog = (models: unknown[]) => ({
  version: 2,
  account_id: 'subject',
  account_key: 'public',
  models,
  secret_unknown: 'strip me',
});
describe('public account media v2', () => {
  it('keeps provider defaults when there are no proven size or ratio choices', () => {
    const selected = accountMediaCatalogV2.parse(
      catalog([
        {
          model_id: 'future-image',
          display_name: 'Future',
          kind: 'image',
          modes: ['text_to_image'],
          sizes: [],
          ratios: [],
        },
      ])
    ).models[0];
    const input = { prompt: 'landscape', mode: 'text_to_image' as const };
    expect(normalizeAccountMediaInput(selected, input)).toEqual({ input, adjustments: [] });
    expect(() => normalizeAccountMediaInput(selected, { ...input, size: '1024x1024' })).toThrow(
      'CLOUD_MEDIA_SIZE_UNSUPPORTED'
    );
    expect(() => normalizeAccountMediaInput(selected, { ...input, mode: 'image_edit' })).toThrow(
      'CLOUD_MEDIA_CAPABILITY_UNSUPPORTED'
    );
  });

  it('preserves only the optional current-group display price fields, including zero and starting prices', () => {
    const prices = [
      { unit: 'image', usd: 0.08 },
      { unit: 'second', usd: 0.01, from: true },
      { unit: 'request', usd: 0 },
      { unit: 'image', usd: 0.08, from: false },
    ];
    const result = accountMediaCatalogV2.parse(
      catalog(prices.map((price, i) => ({ ...model, model_id: `priced-${i}`, price: { ...price, token: 'private' } })))
    );
    expect(result.models.map((selected) => selected.price)).toEqual(prices);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(accountMediaCatalogV2.parse(catalog([model])).models[0]).not.toHaveProperty('price');
  });
  it('drops malformed display prices without removing the model or inventing a replacement price', () => {
    const prices = [
      null,
      [],
      'private',
      {},
      { unit: 'token', usd: 0.08 },
      { unit: 'image', usd: '0.08' },
      { unit: 'image', usd: -0.01 },
      { unit: 'image', usd: NaN },
      { unit: 'image', usd: Infinity },
      { unit: 'image', usd: Number.MAX_SAFE_INTEGER + 1 },
      { unit: 'image', usd: 0.08, from: null },
      { unit: 'image', usd: 0.08, from: 'true' },
    ];
    const result = accountMediaCatalogV2.parse(
      catalog(prices.map((price, i) => ({ ...model, model_id: `unpriced-${i}`, price })))
    );
    expect(result.models).toHaveLength(prices.length);
    for (const selected of result.models) {
      expect(selected.modes).toEqual(model.modes);
      expect(selected).not.toHaveProperty('price');
    }
  });
  it('isolates invalid models and unknown modes/fields while applying local transport ceilings', () => {
    const result = accountMediaCatalogV2.parse(
      catalog([
        { ...model, modes: [...model.modes, 'future_mode'], credential: 'drop' },
        { ...model, model_id: 'bad\nname' },
        { ...model, model_id: 'future', modes: ['future_mode'] },
      ])
    );
    expect(result.models).toHaveLength(1);
    expect(result).not.toHaveProperty('secret_unknown');
    expect(result.models[0]).not.toHaveProperty('credential');
    expect(result.models[0].modes).toEqual(model.modes);
    expect(result.models[0].image_input).toEqual({
      max_count: 9,
      max_bytes: 4 * 1024 * 1024,
      max_total_bytes: 24 * 1024 * 1024,
      mime_types: ['image/jpeg'],
      roles: ['first_frame', 'last_frame'],
    });
    expect(result.models[0].features).toEqual({ seed: false, audio: true });
  });
  it('removes every duplicate identity and malformed limits without invalidating good siblings', () => {
    expect(
      accountMediaCatalogV2
        .parse(
          catalog([
            model,
            model,
            { ...model, model_id: 'good' },
            { ...model, model_id: 'broken', duration: { default_seconds: 100, min_seconds: 4, max_seconds: 8 } },
          ])
        )
        .models.map((m) => m.model_id)
    ).toEqual(['good']);
    expect(accountMediaCatalogV2.safeParse(catalog(Array(2049).fill(model))).success).toBe(false);
    expect(accountMediaCatalogV2.safeParse({ ...catalog([]), account_key: 'bad\n' }).success).toBe(false);
  });
  it('chooses nearest allowed parameters and returns explicit adjustment facts', () => {
    const selected = accountMediaCatalogV2.parse(catalog([model])).models[0];
    const result = normalizeAccountMediaInput(selected, {
      prompt: 'move',
      seconds: 10,
      size: '1920x1080',
      ratio: '4:3',
      mode: 'text_to_video',
    });
    expect(result.input).toMatchObject({ seconds: 8, size: '1280x720', ratio: '16:9' });
    expect(result.adjustments.map((a) => a.field)).toEqual(['seconds', 'size', 'ratio']);
    expect(result.adjustments[0]).toEqual({ field: 'seconds', requested: 10, used: 8 });
  });
  it('never removes references or selects a different model to make a request fit', () => {
    const selected = accountMediaCatalogV2.parse(catalog([model])).models[0];
    expect(() =>
      normalizeAccountMediaInput(selected, {
        prompt: 'move',
        mode: 'multi_reference_video',
        references: [{ role: 'reference', mime_type: 'image/jpeg', data: 'abc=' }],
      })
    ).toThrow('CLOUD_MEDIA_CAPABILITY_UNSUPPORTED');
    expect(() =>
      normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', options: { seed: 0 } })
    ).toThrow('CLOUD_MEDIA_OPTION_UNSUPPORTED');
    expect(() =>
      normalizeAccountMediaInput(selected, {
        prompt: 'move',
        mode: 'first_last_frame_to_video',
        references: [{ role: 'first_frame', mime_type: 'image/jpeg', data: 'abc=' }],
      })
    ).toThrow('CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED');
  });
  it('leaves the existing v1 public shape untouched', () => {
    const v1 = {
      account_id: 's',
      account_key: 'p',
      models: [{ model_id: 'i', display_name: 'I', kind: 'image', capabilities: ['text-to-image'] }],
    };
    expect(accountMediaCatalog.parse(v1)).toEqual(v1);
    expect(accountMediaCatalog.safeParse(catalog([model])).success).toBe(false);
  });
  it('retains text mode when only a reference extension is malformed', () => {
    const result = accountMediaCatalogV2.parse(
      catalog([
        {
          ...model,
          modes: ['text_to_video', 'first_last_frame_to_video', 42],
          image_input: { max_count: 'wrong' },
          features: { seed: 'unknown', audio: true, new_feature: { future: true } },
        },
      ])
    );
    expect(result.models[0].modes).toEqual(['text_to_video']);
    expect(result.models[0].features).toEqual({ audio: true });
  });
  it('keeps explicit aspect ratio coherent with the nearest offered pixel size', () => {
    const selected = accountMediaCatalogV2.parse(
      catalog([{ ...model, sizes: ['1024x1024', '1536x864'], ratios: ['1:1', '16:9'] }])
    ).models[0];
    const result = normalizeAccountMediaInput(selected, {
      prompt: 'wide',
      mode: 'text_to_video',
      size: '1024x1024',
      ratio: '16:9',
    });
    expect(result.input).toMatchObject({ size: '1536x864', ratio: '16:9' });
    expect(result.adjustments).toContainEqual({ field: 'size', requested: '1024x1024', used: '1536x864' });
  });
  it('chooses the closest numeric resolution within the same named family and keeps catalog spelling', () => {
    const selected = accountMediaCatalogV2.parse(catalog([{ ...model, sizes: ['480P', '768P', '2K', '4K'] }]))
      .models[0];
    expect(
      normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', size: '1080p' })
    ).toMatchObject({
      input: { size: '768P' },
      adjustments: [{ field: 'size', requested: '1080p', used: '768P' }],
    });
    expect(normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', size: '5k' }).input.size).toBe(
      '4K'
    );
    expect(
      normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', size: '768p' }).input.size
    ).toBe('768P');
  });
  it('rejects unknown sizes and incomparable resolution families instead of claiming a nearest choice', () => {
    const selected = accountMediaCatalogV2.parse(catalog([{ ...model, sizes: ['768P', '2K', 'auto'] }])).models[0];
    for (const size of ['largest', '1920x1080', 'InfinityP'])
      expect(() => normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', size })).toThrow(
        'CLOUD_MEDIA_SIZE_UNSUPPORTED'
      );
    expect(
      normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', size: 'auto' }).input.size
    ).toBe('auto');
  });
  it('rejects unknown ratios without guessing an adaptive or first catalog value', () => {
    const selected = accountMediaCatalogV2.parse(catalog([{ ...model, ratios: ['adaptive', '16:9'] }])).models[0];
    expect(() =>
      normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', ratio: 'wide' })
    ).toThrow('CLOUD_MEDIA_RATIO_UNSUPPORTED');
    expect(
      normalizeAccountMediaInput(selected, { prompt: 'move', mode: 'text_to_video', ratio: 'adaptive' }).input.ratio
    ).toBe('adaptive');
  });
  it('rejects duplicate duration options consistently with the Core catalog projection', () => {
    const result = accountMediaCatalogV2.parse(
      catalog([{ ...model, duration: { ...model.duration, options_seconds: [4, 5, 5, 8] } }])
    );
    expect(result.models).toEqual([]);
  });
  it('keeps case-insensitive pixel dimensions coherent with an explicit ratio', () => {
    const selected = accountMediaCatalogV2.parse(
      catalog([{ ...model, sizes: ['1024X1024', '1536X864'], ratios: ['16:9'] }])
    ).models[0];
    expect(
      normalizeAccountMediaInput(selected, { prompt: 'wide', mode: 'text_to_video', size: '1024X1024', ratio: '16:9' })
    ).toMatchObject({
      input: { size: '1536X864', ratio: '16:9' },
      adjustments: [{ field: 'size', requested: '1024X1024', used: '1536X864' }],
    });
  });
});
