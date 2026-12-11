import React from 'react';
import { SWRConfig } from 'swr';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { accountMediaId } from '@/common/chat/document/creation/accountMedia';
import { useAccountMedia } from '@/renderer/pages/guid/Creation/useAccountMedia';

const api = vi.hoisted(() => ({
  read: vi.fn(),
  readV2: vi.fn(),
  defaults: vi.fn(),
  setDefault: vi.fn(),
  accountId: 'u1',
  epoch: 0,
}));
vi.mock('@/renderer/components/settings/SettingsModal/CloudAccount/Provider', () => ({
  useOptionalCloudAccount: () => ({
    session: { state: 'connected', account: { id: api.accountId } },
    scope: `${api.accountId}:${api.epoch}`,
    readOwned: (request: { operation: string }) =>
      request.operation === 'mediaModelsV2' ? api.readV2(request) : api.read(request),
    captureScope: () => () => true,
  }),
}));
vi.mock('@/renderer/utils/platform', () => ({ isElectronDesktop: () => true }));
vi.mock('@/common/chat/document/creation/cloudVideoApi', () => ({
  cloudVideoApi: { accountDefaults: api.defaults, setAccountDefault: api.setDefault },
}));
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
);
const fixture = {
  model_id: 'vendor/still',
  display_name: 'Illustration',
  kind: 'image',
  capabilities: ['text-to-image'],
};
const reply = (account_id: string, models: unknown[]) => ({
  success: true,
  data: { account_id, account_key: 'issuer-a-' + account_id, models },
});
const replyV2 = (account_id: string, model_id: string) => ({
  success: true,
  data: {
    version: 2,
    account_id,
    account_key: 'issuer-a-' + account_id,
    models: [{ model_id, display_name: model_id, kind: 'image', modes: ['text_to_image'] }],
  },
});

describe('account media selection for ordinary chats', () => {
  beforeEach(() => {
    api.accountId = 'u1';
    api.epoch = 0;
    api.read.mockReset();
    api.readV2.mockReset().mockResolvedValue({ success: false, code: 'CLOUD_MEDIA_CATALOG_V2_UNAVAILABLE' });
    api.defaults.mockReset().mockResolvedValue({});
    api.setDefault.mockReset().mockResolvedValue({ ok: true });
  });
  it('probes v2 first and uses a v2 catalog without requesting v1', async () => {
    api.readV2.mockResolvedValue({
      success: true,
      data: {
        version: 2,
        account_id: 'u1',
        account_key: 'issuer-a-u1',
        models: [{ ...fixture, capabilities: undefined, modes: ['text_to_image'], sizes: [], ratios: [] }],
      },
    });
    const { result } = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper });
    await waitFor(() => expect(result.current.catalogState).toBe('available'));
    expect(api.readV2).toHaveBeenCalledExactlyOnceWith({ operation: 'mediaModelsV2' });
    expect(api.read).not.toHaveBeenCalled();
    expect(result.current.catalog).toHaveProperty('version', 2);
  });
  it.each(['CLOUD_UNAUTHORIZED', 'CLOUD_RATE_LIMITED', 'CLOUD_PROTOCOL', 'CLOUD_TRANSPORT'])(
    'does not turn a v2 %s failure into a legacy catalog',
    async (code) => {
      api.readV2.mockResolvedValue({ success: false, code });
      api.read.mockResolvedValue(reply('u1', [fixture]));
      const { result } = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper });
      await waitFor(() => expect(result.current.catalogState).toBe('unavailable'));
      expect(api.read).not.toHaveBeenCalled();
    }
  );
  it('keeps malformed v2 data unavailable without using v1', async () => {
    api.readV2.mockResolvedValue(reply('u1', [fixture]));
    const { result } = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper });
    await waitFor(() => expect(result.current.catalogState).toBe('unavailable'));
    expect(api.read).not.toHaveBeenCalled();
  });
  it('shows an empty catalog without selecting a paid model or changing the Agent', async () => {
    api.read.mockResolvedValue(reply('u1', []));
    const { result } = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper });
    await waitFor(() => expect(result.current.catalogState).toBe('empty'));
    expect(api.read).toHaveBeenCalledWith({ operation: 'mediaModels' });
    expect(api.readV2).toHaveBeenCalledWith({ operation: 'mediaModelsV2' });
    expect(api.setDefault).not.toHaveBeenCalled();
  });
  it('pins only the selected media kind; rejects mismatched capabilities and stale account choices', async () => {
    api.read.mockResolvedValue(reply('u1', [fixture]));
    const { result, rerender } = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper });
    await waitFor(() => expect(result.current.catalogState).toBe('available'));
    const id = accountMediaId('issuer-a-u1', fixture.model_id);
    await act(() => result.current.setDefault('image', id));
    expect(api.setDefault).toHaveBeenCalledWith('image', { accountId: 'issuer-a-u1', modelId: fixture.model_id });
    await expect(result.current.setDefault('image', accountMediaId('issuer-b-u1', fixture.model_id))).rejects.toThrow();
    await expect(result.current.setDefault('video', id)).rejects.toThrow();
    api.accountId = 'u2';
    rerender();
    await waitFor(() => expect(result.current.catalogState).toBe('unavailable'));
    expect(result.current.catalog).toBeUndefined();
    await expect(result.current.setDefault('image', id)).rejects.toThrow();
    expect(api.setDefault).toHaveBeenCalledTimes(1);
  });
  it('clears an existing account default when an explicit local model is selected', async () => {
    api.defaults.mockResolvedValue({ image: { accountId: 'u1', modelId: fixture.model_id } });
    const { result } = renderHook(() => useAccountMedia(true, false, 'image'), { wrapper });
    await waitFor(() => expect(api.defaults).toHaveBeenCalled());
    await act(() => result.current.setDefault('image', 'local-image-profile'));
    expect(api.setDefault).toHaveBeenCalledWith('image', undefined);
    expect(api.read).not.toHaveBeenCalled();
  });
  it.each(['image', 'video'] as const)(
    'refreshes a changed %s catalog on entry without repeated reads',
    async (kind) => {
      let now = 1700000000000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const model = {
          ...fixture,
          kind,
          capabilities: [kind === 'image' ? 'text-to-image' : 'text-to-video'],
        };
        api.read.mockResolvedValue(reply('u1', []));
        const { result } = renderHook(() => useAccountMedia(true, true, kind), { wrapper });
        await waitFor(() => expect(result.current.catalogState).toBe('empty'));
        act(() => result.current.refresh(false));
        expect(api.read).toHaveBeenCalledTimes(1);
        now += 30001;
        api.read.mockResolvedValue(reply('u1', [model]));
        act(() => {
          result.current.refresh(false);
          result.current.refresh(false);
        });
        await waitFor(() => expect(result.current.catalogState).toBe('available'));
        expect(result.current.catalog?.models).toEqual([model]);
        expect(api.read).toHaveBeenCalledTimes(2);
        api.read.mockResolvedValue(reply('u1', []));
        act(() => result.current.refresh());
        await waitFor(() => expect(result.current.catalogState).toBe('empty'));
        expect(api.read).toHaveBeenCalledTimes(3);
        expect(api.setDefault).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    }
  );
  it('keeps a delayed catalog from replacing the next account catalog', async () => {
    let finish!: (value: ReturnType<typeof reply>) => void;
    api.read.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { result, rerender } = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper });
    await waitFor(() => expect(api.read).toHaveBeenCalledOnce());
    api.accountId = 'u2';
    api.read.mockResolvedValue(reply('u2', [fixture]));
    rerender();
    await waitFor(() => expect(result.current.catalog?.account_id).toBe('u2'));
    await act(async () => finish(reply('u1', [])));
    expect(result.current.catalog?.account_id).toBe('u2');
    expect(result.current.catalogState).toBe('available');
  });
  it('reprobes after the same account logs in again and fences the old v2 response', async () => {
    let finish!: (value: ReturnType<typeof replyV2>) => void;
    api.readV2.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { result, rerender } = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper });
    await waitFor(() => expect(api.readV2).toHaveBeenCalledOnce());
    api.epoch++;
    api.readV2.mockResolvedValue(replyV2('u1', 'current-session'));
    rerender();
    await waitFor(() => expect(result.current.catalog?.models[0].model_id).toBe('current-session'));
    await act(async () => finish(replyV2('u1', 'previous-session')));
    expect(result.current.catalog?.models[0].model_id).toBe('current-session');
    expect(api.readV2).toHaveBeenCalledTimes(2);
    expect(api.read).not.toHaveBeenCalled();
  });
  it.each(['empty', 'rate-limited'] as const)(
    'shares %s catalog freshness across new-chat navigation',
    async (state) => {
      api.read.mockResolvedValue(
        state === 'empty' ? reply('u1', []) : { success: false, code: 'CLOUD_RATE_LIMITED', retry_after: 90 }
      );
      const cache = new Map();
      const sharedWrapper = ({ children }: React.PropsWithChildren) => (
        <SWRConfig value={{ provider: () => cache }}>{children}</SWRConfig>
      );
      const first = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper: sharedWrapper });
      const expected = state === 'empty' ? 'empty' : 'unavailable';
      await waitFor(() => expect(first.result.current.catalogState).toBe(expected));
      first.unmount();
      const second = renderHook(() => useAccountMedia(true, true, 'image'), { wrapper: sharedWrapper });
      await waitFor(() => expect(second.result.current.catalogState).toBe(expected));
      expect(api.read).toHaveBeenCalledTimes(1);
      act(() => second.result.current.refresh(false));
      expect(api.read).toHaveBeenCalledTimes(1);
    }
  );
});
