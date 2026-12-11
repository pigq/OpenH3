import React from 'react';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudCreationModels } from '@/common/chat/document/creation/cloudModels';
import { accountMediaRef } from '@/common/chat/document/creation/accountMedia';
import type { IProvider } from '@/common/config/storage';
import CloudModelSetup from '@/renderer/pages/guid/Creation/CloudModelSetup';
import useConfigModelListWithImage from '@/renderer/hooks/agent/useConfigModelListWithImage';

const state = vi.hoisted(() => ({ providers: [] as IProvider[], create: vi.fn(), update: vi.fn(), mutate: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/common', () => ({
  ipcBridge: { mode: { createProvider: { invoke: state.create }, updateProvider: { invoke: state.update } } },
}));
vi.mock('@/renderer/hooks/agent/useModelProviderList', () => ({
  useProvidersQuery: () => ({ data: state.providers, mutate: state.mutate }),
}));

const provider = (): IProvider => ({
  id: 'mine',
  name: 'My APIYi',
  platform: 'openai',
  base_url: 'https://api.apiyi.com/v1',
  api_key: 'private-existing-key',
  models: ['gpt-image-2.5-all', 'chat-model'],
});
beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }))
  );
  vi.clearAllMocks();
  state.providers = [];
  state.create.mockImplementation(async (body) => ({ id: 'created', ...body }));
  state.update.mockImplementation(async (body) => ({ ...provider(), ...body }));
  state.mutate.mockResolvedValue(undefined);
});

describe('cloud creation catalog and setup', () => {
  it('supplements current image model IDs for existing Gemini and OpenRouter accounts', () => {
    state.providers = [
      { ...provider(), id: 'google', platform: 'gemini', base_url: '', models: ['chat-model'] },
      { ...provider(), id: 'router', platform: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', models: [] },
    ];
    const { result } = renderHook(() => useConfigModelListWithImage());
    const models = cloudCreationModels(result.current.modelListWithImage, 'image');
    expect(models.find((model) => model.provider?.id === 'google')?.name).toBe('gemini-2.5-flash-image');
    expect(models.find((model) => model.provider?.id === 'router')?.name).toBe('google/gemini-2.5-flash-image');
    expect(state.providers[0].models).toEqual(['chat-model']);
  });

  it('keeps the image catalog empty without user providers or account models', () => {
    expect(cloudCreationModels([], 'image')).toEqual([]);
    expect(cloudCreationModels([], 'video')[0]).toMatchObject({ available: false, state: 'not-configured' });
  });

  it('replaces the documented H3 preset with its saved connection', () => {
    const models = cloudCreationModels([], 'video', [
      {
        id: 'mine',
        name: 'MiniMax H3',
        protocol: 'vllm-h3',
        baseUrl: 'http://10.1.1.32:8091/v1/',
        model: '/home/huhq/h3/models/MiniMax-H3',
        hasApiKey: false,
      },
    ]);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ id: 'cloud-video:mine', available: true, state: 'configured' });
  });

  it('merges the public catalog with user providers and honors disabled models', () => {
    const mine = provider();
    const models = cloudCreationModels([mine], 'image');
    expect(models.filter((model) => model.name === 'gpt-image-2.5-all')).toHaveLength(1);
    expect(models[0]).toMatchObject({ id: 'mine::gpt-image-2.5-all', available: true });
    expect(cloudCreationModels([{ ...mine, api_key: '' }], 'image')[0].available).toBe(false);
    expect(
      cloudCreationModels([{ ...mine, model_enabled: { 'gpt-image-2.5-all': false } }], 'image').some(
        (model) => model.provider?.id === mine.id
      )
    ).toBe(false);
  });

  it('opens a blank custom service form and saves the user endpoint and model', async () => {
    const saved = vi.fn();
    render(
      <CloudModelSetup
        model={{
          id: 'custom-image',
          name: '',
          kind: 'image',
          source: 'cloud',
          state: 'not-configured',
          available: false,
        }}
        onClose={vi.fn()}
        onSaved={saved}
      />
    );
    expect(screen.queryByLabelText('guid.creation.cloudSetup.catalog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('guid.creation.cloudSetup.provider')).toHaveValue('');
    expect(screen.getByLabelText('guid.creation.cloudSetup.baseUrl')).toHaveValue('');
    expect(screen.getByLabelText('guid.creation.model')).toHaveValue('');
    expect(screen.getByLabelText('settings.apiKey')).toHaveAttribute(
      'placeholder',
      'guid.creation.cloudSetup.keyPlaceholder'
    );
    fireEvent.change(screen.getByLabelText('guid.creation.cloudSetup.provider'), { target: { value: 'My service' } });
    fireEvent.change(screen.getByLabelText('guid.creation.cloudSetup.baseUrl'), {
      target: { value: 'https://my.example/v1' },
    });
    fireEvent.change(screen.getByLabelText('guid.creation.model'), { target: { value: 'gpt-image-2.5-all' } });
    fireEvent.change(screen.getByLabelText('settings.apiKey'), { target: { value: 'user-test-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(saved).toHaveBeenCalledWith('created::gpt-image-2.5-all'));
    expect(state.create).toHaveBeenCalledWith(
      expect.objectContaining({
        api_key: 'user-test-key',
        base_url: 'https://my.example/v1',
        models: ['gpt-image-2.5-all'],
      })
    );
  });

  it('keeps an existing key and unrelated models when editing the same endpoint', async () => {
    state.providers = [provider()];
    render(
      <CloudModelSetup model={cloudCreationModels(state.providers, 'image')[0]} onClose={vi.fn()} onSaved={vi.fn()} />
    );
    expect(screen.getByLabelText('settings.apiKey')).toHaveValue('');
    expect(screen.getByLabelText('settings.apiKey')).toHaveAttribute('placeholder', 'guid.creation.cloudSetup.keyHint');
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(state.update).toHaveBeenCalled());
    expect(state.update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'mine',
        api_key: 'private-existing-key',
        models: ['gpt-image-2.5-all', 'chat-model'],
      })
    );
  });
  it('keeps a managed cloud provider separate when adding a custom image service', async () => {
    state.providers = [{ ...provider(), managed_by: 'cloud_account' }];
    render(
      <CloudModelSetup
        model={{
          id: 'custom-image',
          name: '',
          kind: 'image',
          source: 'cloud',
          state: 'not-configured',
          available: false,
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText('guid.creation.cloudSetup.provider'), { target: { value: 'My service' } });
    fireEvent.change(screen.getByLabelText('guid.creation.cloudSetup.baseUrl'), {
      target: { value: provider().base_url },
    });
    fireEvent.change(screen.getByLabelText('guid.creation.model'), { target: { value: 'gpt-image-2.5-all' } });
    fireEvent.change(screen.getByLabelText('settings.apiKey'), { target: { value: 'my-service-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(state.create).toHaveBeenCalled());
    expect(state.update).not.toHaveBeenCalled();
  });

  it('edits the selected account when two providers share the same API URL', async () => {
    state.providers = [{ ...provider(), id: 'other-account', api_key: 'other-key' }, provider()];
    const selected = cloudCreationModels(state.providers, 'image').find((model) => model.provider?.id === 'mine')!;
    render(<CloudModelSetup model={selected} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(state.update).toHaveBeenCalled());
    expect(state.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'mine', api_key: 'private-existing-key' }));
  });

  it('requires an explicit new key when the endpoint is changed', async () => {
    state.providers = [provider()];
    render(
      <CloudModelSetup model={cloudCreationModels(state.providers, 'image')[0]} onClose={vi.fn()} onSaved={vi.fn()} />
    );
    fireEvent.change(screen.getByLabelText('guid.creation.cloudSetup.baseUrl'), {
      target: { value: 'https://other.example/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await screen.findByText('guid.creation.cloudSetup.invalid');
    expect(state.update).not.toHaveBeenCalled();
  });
});
describe('native account media catalog', () => {
  const account = {
    account_id: 'u1',
    account_key: 'issuer-a-u1',
    models: [
      {
        model_id: 'studio/a:b',
        display_name: 'Illustration',
        kind: 'image' as const,
        capabilities: ['text-to-image' as const],
      },
      {
        model_id: 'studio/video',
        display_name: 'Motion',
        kind: 'video' as const,
        capabilities: ['image-to-video' as const],
      },
    ],
  };
  it('offers each verified model in its own creation slot without a provider key', () => {
    for (const kind of ['image', 'video'] as const) {
      const [model] = cloudCreationModels([], kind, [], account);
      expect(model.available).toBe(true);
      expect(model.provider).toBeUndefined();
      expect(accountMediaRef(model.id)).toEqual({
        accountId: 'issuer-a-u1',
        modelId: account.models.find((m) => m.kind === kind)?.model_id,
      });
    }
  });
  it('carries v2 capability facts with the selected account model', () => {
    const model = {
      model_id: 'studio/edit',
      display_name: 'Edit',
      kind: 'image' as const,
      modes: ['text_to_image' as const, 'image_edit' as const],
      image_input: {
        max_count: 4,
        mime_types: ['image/png', 'image/jpeg'],
        max_bytes: 4 * 1024 * 1024,
        max_total_bytes: 16 * 1024 * 1024,
        roles: ['reference' as const],
      },
      sizes: ['1024x1024'],
      ratios: ['1:1'],
    };
    const models = cloudCreationModels([], 'image', [], { ...account, version: 2 as const, models: [model] });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ name: 'Edit', accountMedia: model, available: true });
    expect(models[0].capabilities).toBeUndefined();
  });
  it('keeps an empty media catalog empty even when a managed text model looks like an image model', () => {
    const providers = [
      {
        id: 'account',
        managed_by: 'cloud_account',
        name: 'Account',
        platform: 'openai',
        models: ['gpt-image-test'],
        api_key: '',
      },
    ] as IProvider[];
    const models = cloudCreationModels(providers, 'image', [], {
      account_id: 'u1',
      account_key: 'issuer-a-u1',
      models: [],
    });
    expect(models.some((m) => m.available || m.name === 'gpt-image-test')).toBe(false);
  });
});
