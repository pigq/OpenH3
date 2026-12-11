import React, { useState } from 'react';
import { Alert, Button, Form, Input, Message, Modal } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ipcBridge } from '@/common';
import type { CreationModel } from '@/common/chat/document/creation/creation';
import type { IProvider } from '@/common/config/storage';
import { isImageGenSupported } from '@/common/utils/imageModelAllowlist';
import { useProvidersQuery } from '@/renderer/hooks/agent/useModelProviderList';

type Props = { model: CreationModel; onClose: () => void; onSaved: (id: string) => void };

export default function CloudModelSetup({ model, onClose, onSaved }: Props) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data, mutate } = useProvidersQuery();
  const [name, setName] = useState<string>(model.provider?.name ?? '');
  const platform = model.provider?.platform ?? 'openai';
  const [baseUrl, setBaseUrl] = useState<string>(model.provider?.base_url ?? '');
  const [modelName, setModelName] = useState<string>(model.provider?.use_model ?? '');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, contextHolder] = Message.useMessage();
  const save = async () => {
    const existing = model.provider
      ? (data ?? []).find((provider) => provider.id === model.provider?.id)
      : (data ?? []).find(
          (provider) =>
            provider.managed_by !== 'cloud_account' &&
            provider.platform === platform &&
            provider.base_url.replace(/\/+$/, '') === baseUrl.trim().replace(/\/+$/, '')
        );
    const sameEndpoint =
      existing?.platform === platform && existing.base_url.replace(/\/+$/, '') === baseUrl.trim().replace(/\/+$/, '');
    const key = apiKey.trim() || (sameEndpoint ? existing.api_key : '') || '';
    try {
      if (!name.trim() || !modelName.trim() || !key) throw new Error('invalid');
      if (baseUrl.trim() && !['http:', 'https:'].includes(new URL(baseUrl.trim()).protocol)) throw new Error('invalid');
      if (!baseUrl.trim() && platform !== 'gemini') throw new Error('invalid');
      if (!isImageGenSupported({ platform, base_url: baseUrl.trim(), name }, modelName.trim()))
        throw new Error('invalid');
    } catch {
      message.error(t('guid.creation.cloudSetup.invalid'));
      return;
    }
    setSaving(true);
    try {
      const values = {
        name: name.trim(),
        platform,
        base_url: baseUrl.trim().replace(/\/+$/, ''),
        api_key: key,
        models: [...new Set([...(existing?.models ?? []), modelName.trim()])],
        enabled: true,
        model_enabled: { ...existing?.model_enabled, [modelName.trim()]: true },
      };
      const saved: IProvider = existing
        ? await ipcBridge.mode.updateProvider.invoke({ id: existing.id, ...values })
        : await ipcBridge.mode.createProvider.invoke(values);
      await mutate((providers) => [...(providers ?? []).filter((provider) => provider.id !== saved.id), saved], false);
      setApiKey('');
      onSaved(`${saved.id}::${modelName.trim()}`);
    } catch {
      message.error(t('guid.creation.cloudSetup.saveFailed'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      visible
      title={t(model.provider ? 'guid.creation.configureCloud' : 'guid.creation.addCustomImage')}
      onCancel={onClose}
      onOk={() => void save()}
      okText={t('common.save')}
      confirmLoading={saving}
      style={{ width: 520, maxWidth: 'calc(100vw - 32px)' }}
    >
      {contextHolder}
      <Alert type='info' content={t('guid.creation.cloudSetup.hint')} className='mb-16px' />
      <Form layout='vertical'>
        <Form.Item label={t('guid.creation.cloudSetup.provider')}>
          <Input aria-label={t('guid.creation.cloudSetup.provider')} value={name} onChange={setName} />
        </Form.Item>
        <Form.Item label={t('guid.creation.cloudSetup.baseUrl')}>
          <Input aria-label={t('guid.creation.cloudSetup.baseUrl')} value={baseUrl} onChange={setBaseUrl} />
        </Form.Item>
        <Form.Item label={t('guid.creation.model')}>
          <Input aria-label={t('guid.creation.model')} value={modelName} onChange={setModelName} />
        </Form.Item>
        <Form.Item label={t('settings.apiKey')}>
          <Input.Password
            aria-label={t('settings.apiKey')}
            value={apiKey}
            onChange={setApiKey}
            autoComplete='new-password'
            placeholder={t(
              model.provider ? 'guid.creation.cloudSetup.keyHint' : 'guid.creation.cloudSetup.keyPlaceholder'
            )}
          />
        </Form.Item>
      </Form>
      <Button
        type='text'
        onClick={() => {
          onClose();
          navigate('/settings/model');
        }}
      >
        {t('guid.creation.cloudSetup.advanced')}
      </Button>
    </Modal>
  );
}
