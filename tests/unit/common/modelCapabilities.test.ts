import { describe, expect, it } from 'vitest';

import { updateModelSettings } from '../../../packages/desktop/src/common/utils/modelCapabilities';

describe('updateModelSettings', () => {
  it('preserves service-owned media capabilities when model settings are edited', () => {
    const current = {
      'managed-model': {
        supports_tools: true,
        image_input: 'supported' as const,
        audio_input: 'supported' as const,
      },
    };

    expect(updateModelSettings(current, ['managed-model'], 'unsupported', 'auto')['managed-model']).toEqual({
      supports_tools: true,
      image_input: 'unsupported',
      audio_input: 'supported',
    });
    expect(updateModelSettings(current, ['managed-model'], 'auto', 'auto')['managed-model']).toEqual({
      supports_tools: true,
      audio_input: 'supported',
    });
  });
});
