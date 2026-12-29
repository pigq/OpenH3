import { bench, describe } from 'vitest';
import { accountMediaCatalogV2, normalizeAccountMediaInput } from '@/common/chat/document/creation/accountMedia';

const image = {
  model_id: 'image',
  display_name: 'Image',
  kind: 'image',
  modes: ['text_to_image', 'image_edit'],
  image_input: {
    roles: ['reference'],
    mime_types: ['image/png', 'image/jpeg'],
    max_count: 4,
    max_bytes: 4194304,
    max_total_bytes: 16777216,
  },
  sizes: ['1024x1024', '1536x1024'],
  ratios: [],
};
const video = {
  model_id: 'video',
  display_name: 'Video',
  kind: 'video',
  modes: ['text_to_video'],
  duration: { min_seconds: 5, default_seconds: 5, max_seconds: 10, options_seconds: [5, 8, 10] },
};
const catalog = (count: number) => ({
  version: 2,
  account_id: 'fixture',
  account_key: 'fixture-key',
  models: Array.from({ length: count }, (_, index) => ({
    ...(index % 2 === 0 ? image : video),
    model_id: `model-${index}`,
  })),
});

describe('Account media catalog', () => {
  for (const count of [32, 256]) {
    const response = catalog(count);
    bench(`parse ${count} image and video models`, () => {
      accountMediaCatalogV2.parse(response);
    });
  }
});

describe('Selected model parameters', () => {
  const selected = accountMediaCatalogV2.parse(catalog(2)).models[1];
  bench('normalize video duration', () => {
    normalizeAccountMediaInput(selected, { prompt: 'fixture', mode: 'text_to_video', seconds: 7 });
  });
});
