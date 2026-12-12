import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import zhCN from '@/renderer/services/i18n/locales/zh-CN/guid.json';
import type { CreationModel } from '@/common/chat/document/creation/creation';
import CreationControls from '@/renderer/pages/guid/Creation/CreationControls';

const translation = vi.hoisted(() => ({ actual: undefined as ((key: string, values?: object) => string) | undefined }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, values?: object) =>
      translation.actual?.(key, values) ?? (values ? `${key}:${JSON.stringify(values)}` : key),
  }),
}));
vi.mock('@/renderer/pages/guid/Creation/CloudModelSetup', () => ({
  default: ({ model }: { model: CreationModel }) => <div data-testid='custom-image-setup'>{model.provider?.name}</div>,
}));

describe('creation model selection', () => {
  beforeEach(() => {
    translation.actual = undefined;
  });
  const existing: CreationModel = {
    id: 'legacy-h3',
    name: 'Existing H3',
    profileId: 'legacy-h3',
    family: 'h3',
    kind: 'video',
    source: 'local',
    state: 'downloaded',
    available: false,
    intent: 'generate',
  };
  const missing: CreationModel = {
    id: 'fasth3-omni',
    name: 'Missing Omni',
    family: 'fasth3-omni',
    kind: 'video',
    source: 'local',
    state: 'not-installed',
    available: false,
  };
  it.each(['unavailable', 'unsupported'] as const)('shows %s before the saved account default label', (state) => {
    const model: CreationModel = {
      id: 'account-media:["u1","removed"]',
      name: 'Removed',
      source: 'cloud',
      kind: 'video',
      state,
      available: false,
    };
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
        accountMedia={{
          accountId: 'u1',
          catalog: undefined,
          catalogState: 'available',
          defaultModel: { accountId: 'u1', modelId: 'removed' },
          setDefault: vi.fn(),
          refresh: vi.fn(),
        }}
      />
    );
    expect(screen.getByTestId('creation-model-selector')).toHaveTextContent(`guid.creation.states.${state}`);
    expect(screen.getByTestId('creation-model-selector')).not.toHaveTextContent('guid.creation.chatDefault');
  });
  function setup() {
    const onChange = vi.fn(),
      onManageLocal = vi.fn();
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'local', modelIds: {} }}
        models={[existing, missing]}
        model={existing}
        onChange={onChange}
        onManageLocal={onManageLocal}
      />
    );
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    return { onChange, onManageLocal };
  }
  it('shows the signed-in account section as empty without offering an account setup or a fake model', async () => {
    const model: CreationModel = {
      id: 'preset::cloud-video',
      name: 'MiniMax H3',
      source: 'cloud',
      kind: 'video',
      state: 'not-configured',
      available: false,
    };
    const setDefault = vi.fn();
    const refresh = vi.fn();
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
        accountMedia={{
          accountId: 'u1',
          catalog: { account_id: 'u1', account_key: 'issuer-a-u1', models: [] },
          catalogState: 'empty',
          setDefault,
          defaultModel: undefined,
          refresh,
        }}
      />
    );
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    expect(await screen.findByText('guid.creation.noAccountModels')).toBeVisible();
    expect(screen.getByText('settings.cloudAccount.title')).toBeVisible();
    expect(refresh).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.cloudAccount.refreshCatalog' }));
    expect(refresh).toHaveBeenLastCalledWith();
    expect(setDefault).not.toHaveBeenCalled();
  });
  it('saves the account default only on an explicit model selection and exposes first-frame support', async () => {
    const model: CreationModel = {
      id: 'account-media:["u1","clip"]',
      name: 'Clip',
      source: 'cloud',
      kind: 'video',
      state: 'configured',
      available: true,
      capabilities: ['image-to-video'],
    };
    const setDefault = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn();
    const onChange = vi.fn();
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={onChange}
        onManageLocal={vi.fn()}
        accountMedia={{
          accountId: 'u1',
          catalog: undefined,
          catalogState: 'available',
          setDefault,
          defaultModel: undefined,
          refresh,
        }}
      />
    );
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    const choice = await screen.findByRole('menuitem', {
      name: /Clip.*guid.creation.media.modes.first_frame_to_video/,
    });
    expect(refresh).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.cloudAccount.refreshCatalog' }));
    expect(refresh).toHaveBeenLastCalledWith();
    expect(setDefault).not.toHaveBeenCalled();
    fireEvent.click(choice);
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(setDefault).toHaveBeenCalledWith('video', model.id);
  });
  it('selects a downloaded profile for generation without replacing the prompt with repair', async () => {
    const { onChange, onManageLocal } = setup();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Existing H3/ }));
    expect(onChange).toHaveBeenCalledOnce();
    expect(onManageLocal).not.toHaveBeenCalled();
  });
  it('offers installation only when there is no registered profile', async () => {
    const { onManageLocal } = setup();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Missing Omni/ }));
    expect(onManageLocal).toHaveBeenCalledWith(missing);
  });
  it('keeps explicit repair available independently of selecting the model', async () => {
    const { onManageLocal } = setup();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'guid.creation.manageLocal' }));
    expect(onManageLocal).toHaveBeenCalledWith(existing);
  });

  it('shows a clear local empty state with a management action and no invented model choices', async () => {
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'local', modelIds: {} }}
        models={[]}
        model={{
          id: 'empty:local-video',
          name: '',
          kind: 'video',
          source: 'local',
          state: 'not-installed',
          available: false,
        }}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
      />
    );
    expect(screen.getByTestId('creation-model-selector')).toHaveTextContent('guid.creation.noLocalModels');
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    expect(await screen.findByRole('menuitem', { name: 'guid.creation.noLocalModelsHint' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('menuitem', { name: 'guid.creation.manageLocal' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /H3/ })).not.toBeInTheDocument();
  });
  it('opens the generic image service setup from an empty catalog', async () => {
    render(
      <CreationControls
        selection={{ kind: 'image', source: 'cloud', modelIds: {} }}
        models={[]}
        model={{
          id: 'empty:cloud-image',
          name: '',
          kind: 'image',
          source: 'cloud',
          state: 'not-configured',
          available: false,
        }}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
      />
    );
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'guid.creation.addCustomImage' }));
    expect(screen.getByTestId('custom-image-setup')).toBeVisible();
    expect(screen.queryByText(/APIYi|OpenRouter|Gemini/)).not.toBeInTheDocument();
  });
  it('shows declared v2 facts and an overflow hint without removing attachments or changing the model', async () => {
    const onChange = vi.fn();
    const model: CreationModel = {
      id: 'account-media:["u1","edit"]',
      name: 'Edit',
      kind: 'image',
      source: 'cloud',
      state: 'configured',
      available: true,
      accountMedia: {
        model_id: 'edit',
        display_name: 'Edit',
        kind: 'image',
        modes: ['text_to_image', 'image_edit'],
        sizes: ['1024x1024'],
        ratios: ['1:1'],
        image_input: {
          max_count: 2,
          max_bytes: 2097152,
          max_total_bytes: 4194304,
          mime_types: ['image/png', 'image/jpeg'],
          roles: ['reference'],
        },
      },
    };
    const files = ['/one.png', '/two.jpg', '/three.webp', '/notes.txt'];
    render(
      <CreationControls
        selection={{ kind: 'image', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={onChange}
        onManageLocal={vi.fn()}
        files={files}
      />
    );
    const hint = screen.getByTestId('creation-model-capabilities');
    expect(hint).toHaveTextContent('guid.creation.media.modes.image_edit');
    expect(hint).toHaveTextContent('guid.creation.media.referenceCount:{"count":2}');
    expect(hint).not.toHaveTextContent(/1024x1024|MiB|PNG|JPEG|text_to_image/);
    expect(hint).toHaveTextContent('1:1');
    expect(screen.getByTestId('creation-reference-limit')).toHaveTextContent(
      'guid.creation.media.referenceLimit:{"count":2,"excess":1}'
    );
    expect(files).toHaveLength(4);
    expect(onChange).not.toHaveBeenCalled();
  });
  it('shows video duration and frame support without advertising input video or audio', () => {
    const model: CreationModel = {
      id: 'account-media:["u1","motion"]',
      name: 'Motion',
      kind: 'video',
      source: 'cloud',
      state: 'configured',
      available: true,
      accountMedia: {
        model_id: 'motion',
        display_name: 'Motion',
        kind: 'video',
        modes: ['text_to_video', 'first_last_frame_to_video', 'multi_reference_video'],
        sizes: ['768P', '2K', '1536x1024'],
        ratios: ['16:9'],
        duration: { min_seconds: 4, max_seconds: 15, default_seconds: 5 },
        features: { input_video: true, input_audio: true },
        image_input: {
          max_count: 9,
          max_bytes: 4194304,
          max_total_bytes: 25165824,
          mime_types: ['image/png'],
          roles: ['first_frame', 'last_frame', 'reference'],
        },
      },
    };
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
      />
    );
    const hint = screen.getByTestId('creation-model-capabilities');
    expect(hint).toHaveTextContent('guid.creation.media.modes.first_last_frame_to_video');
    expect(hint).toHaveTextContent('guid.creation.media.duration:{"min":4,"max":15}');
    expect(hint).toHaveTextContent('guid.creation.media.sizes:{"values":"768P/2K"}');
    expect(hint).not.toHaveTextContent(/1536x1024|MiB|PNG|text_to_video/);
    expect(hint).not.toHaveTextContent('input_video');
    expect(hint).not.toHaveTextContent('input_audio');
  });
  it('hides reference limits when the catalog declares only text generation', () => {
    const model: CreationModel = {
      id: 'account-media:["u1","plain"]',
      name: 'Plain',
      kind: 'image',
      source: 'cloud',
      state: 'configured',
      available: true,
      accountMedia: {
        model_id: 'plain',
        display_name: 'Plain',
        kind: 'image',
        modes: ['text_to_image'],
        sizes: ['1024x1024'],
        ratios: ['1:1', '3:2'],
        image_input: {
          max_count: 4,
          max_bytes: 4194304,
          max_total_bytes: 16777216,
          mime_types: ['image/png'],
          roles: ['reference'],
        },
      },
    };
    render(
      <CreationControls
        selection={{ kind: 'image', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
      />
    );
    expect(screen.queryByTestId('creation-model-capabilities')).not.toBeInTheDocument();
  });
  it('limits the hint to two images for a model offering only first and last frames', () => {
    const model: CreationModel = {
      id: 'account-media:["u1","frames"]',
      name: 'Frames',
      kind: 'video',
      source: 'cloud',
      state: 'configured',
      available: true,
      accountMedia: {
        model_id: 'frames',
        display_name: 'Frames',
        kind: 'video',
        modes: ['first_last_frame_to_video'],
        sizes: [],
        ratios: [],
        image_input: {
          max_count: 9,
          max_bytes: 4194304,
          max_total_bytes: 25165824,
          mime_types: ['image/png'],
          roles: ['first_frame', 'last_frame'],
        },
      },
    };
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
        files={['/first.png', '/last.png', '/extra.png']}
      />
    );
    expect(screen.getByTestId('creation-model-capabilities')).toHaveTextContent(
      'guid.creation.media.modes.first_last_frame_to_video'
    );
    expect(screen.getByTestId('creation-reference-limit')).toBeVisible();
  });
  it('uses concise Chinese capability copy and keeps text-only models free of sublabels', async () => {
    const locale = i18next.createInstance();
    await locale.init({
      lng: 'zh-CN',
      resources: { 'zh-CN': { translation: { guid: zhCN } } },
      initImmediate: false,
      interpolation: { escapeValue: false },
    });
    translation.actual = (key, values) => locale.t(key, values);
    const model: CreationModel = {
      id: 'account-media:["u1","edit"]',
      name: 'Edit',
      kind: 'image',
      source: 'cloud',
      state: 'configured',
      available: true,
      accountMedia: {
        model_id: 'edit',
        display_name: 'Edit',
        kind: 'image',
        modes: ['text_to_image', 'image_edit'],
        sizes: ['1024x1024'],
        ratios: ['1:1', '3:2'],
        image_input: {
          max_count: 2,
          max_bytes: 4194304,
          max_total_bytes: 8388608,
          mime_types: ['image/png'],
          roles: ['reference'],
        },
      },
    };
    const plain: CreationModel = {
      ...model,
      id: 'plain',
      name: 'Plain',
      accountMedia: { ...model.accountMedia!, modes: ['text_to_image'] },
    };
    render(
      <CreationControls
        selection={{ kind: 'image', source: 'cloud', modelIds: {} }}
        models={[model, plain]}
        model={model}
        accountMedia={{
          catalogState: 'available',
          accountId: 'u1',
          catalog: undefined,
          setDefault: vi.fn(),
          defaultModel: { accountId: 'u1', modelId: 'edit' },
          refresh: vi.fn(),
        }}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
        files={['/one.png', '/two.png', '/three.png']}
      />
    );
    expect(screen.getByTestId('creation-model-capabilities')).toHaveTextContent(
      /^可改图 · 最多 2 张参考图 · 比例 1:1、3:2$/
    );
    expect(screen.getByTestId('creation-reference-limit')).toHaveTextContent(
      '这个模型最多用 2 张参考图，请删掉 1 张，或换一个支持更多参考图的模型。'
    );
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    expect(await screen.findByRole('menuitem', { name: /Edit.*可改图.*创作默认/ })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: /Plain.*已保存/ })).toBeVisible();
    expect(screen.queryByText('文生图')).not.toBeInTheDocument();
  });
  it('shows concise Chinese video facts without repeating transport details', async () => {
    const locale = i18next.createInstance();
    await locale.init({
      lng: 'zh-CN',
      resources: { 'zh-CN': { translation: { guid: zhCN } } },
      initImmediate: false,
      interpolation: { escapeValue: false },
    });
    translation.actual = (key, values) => locale.t(key, values);
    const model: CreationModel = {
      id: 'motion',
      name: 'Motion',
      kind: 'video',
      source: 'cloud',
      state: 'configured',
      available: true,
      accountMedia: {
        model_id: 'motion',
        display_name: 'Motion',
        kind: 'video',
        modes: ['text_to_video', 'first_frame_to_video', 'first_last_frame_to_video', 'multi_reference_video'],
        sizes: ['768P', '2K', '1536x1024'],
        ratios: ['16:9'],
        duration: { min_seconds: 4, max_seconds: 15, default_seconds: 5 },
        image_input: {
          max_count: 9,
          max_bytes: 4194304,
          max_total_bytes: 25165824,
          mime_types: ['image/png'],
          roles: ['first_frame', 'last_frame', 'reference'],
        },
      },
    };
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
      />
    );
    expect(screen.getByTestId('creation-model-capabilities')).toHaveTextContent(
      /^图生视频 · 首尾帧 · 最多 9 张参考图 · 时长4–15秒 · 比例 16:9 · 分辨率 768P\/2K$/
    );
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    expect(await screen.findByRole('menuitem', { name: /Motion.*图生视频 · 首尾帧 · 多参考.*已保存/ })).toBeVisible();
    expect(screen.queryByText('文生视频')).not.toBeInTheDocument();
  });
  it('shows honest readiness for every local model and separates scan diagnostics', async () => {
    const locale = i18next.createInstance();
    await locale.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: { guid: zhCN } } }, initImmediate: false });
    translation.actual = (key, values) => locale.t(key, values);
    const models: CreationModel[] = [
      existing,
      missing,
      { ...existing, id: 'repair', name: 'Repair', state: 'invalid' },
      { ...existing, id: 'ready', name: 'Ready', state: 'verified', available: true },
      { ...existing, id: 'unknown', name: 'Unknown', state: 'unavailable' },
    ];
    render(
      <CreationControls
        selection={{ kind: 'video', source: 'local', modelIds: {} }}
        models={models}
        model={existing}
        inventoryError='scan failed'
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
      />
    );
    expect(screen.getByTestId('creation-model-selector')).toHaveTextContent('已安装');
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    expect(await screen.findByRole('menuitem', { name: /Existing H3.*已安装/ })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: /Missing Omni.*未安装/ })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: /Repair.*需修复/ })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: /Ready.*已安装/ })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: /Unknown.*状态不可用/ })).toBeVisible();
    const diagnostics = screen.getByTestId('creation-inventory-diagnostics');
    expect(diagnostics).toHaveTextContent('扫描诊断（非模型）');
    expect(diagnostics).not.toHaveTextContent('已安装');
  });
  it.each([
    [{ unit: 'image', usd: 0.08 }, '约 $0.08/张'],
    [{ unit: 'second', usd: 0.02, from: true }, '约 $0.02/秒起'],
    [{ unit: 'request', usd: 0, from: false }, '约 $0/次'],
  ] as const)('shows only published account prices in the menu and selected hint', async (price, expected) => {
    const locale = i18next.createInstance();
    await locale.init({
      lng: 'zh-CN',
      resources: { 'zh-CN': { translation: { guid: zhCN } } },
      initImmediate: false,
      interpolation: { escapeValue: false },
    });
    translation.actual = (key, values) => locale.t(key, values);
    const model: CreationModel = {
      id: 'priced',
      name: 'Priced',
      kind: 'image',
      source: 'cloud',
      state: 'configured',
      available: true,
      accountMedia: {
        model_id: 'priced',
        display_name: 'Priced',
        kind: 'image',
        modes: ['text_to_image'],
        sizes: ['1024x1024'],
        ratios: ['1:1'],
        price,
      },
    };
    render(
      <CreationControls
        selection={{ kind: 'image', source: 'cloud', modelIds: {} }}
        models={[model]}
        model={model}
        onChange={vi.fn()}
        onManageLocal={vi.fn()}
      />
    );
    expect(screen.getByTestId('creation-model-capabilities')).toHaveTextContent(expected);
    expect(screen.getByTestId('creation-model-capabilities')).not.toHaveTextContent('比例');
    fireEvent.click(screen.getByTestId('creation-model-selector'));
    expect(
      await screen.findByRole('menuitem', { name: new RegExp(`Priced.*${expected.replaceAll('$', '\\$')}.*已保存`) })
    ).toBeVisible();
  });
});
