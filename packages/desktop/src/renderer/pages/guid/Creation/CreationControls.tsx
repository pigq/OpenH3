import React, { useState } from 'react';
import { Button, Dropdown, Menu, Message, Modal } from '@arco-design/web-react';
import { Check, Down, Info, Magic, Plus, SettingConfig } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { useAccountMedia } from './useAccountMedia';
import { ACCOUNT_MEDIA_BUDGET, accountMediaId } from '@/common/chat/document/creation/accountMedia';
import { imageExts } from '@/renderer/services/FileService';
import { formatCurrency } from '@/renderer/services/i18n/format';
import CloudModelSetup from './CloudModelSetup';
import CloudVideoSetup from './CloudVideoSetup';
import type {
  CreationKind,
  CreationModel,
  CreationSelection,
  CreationSource,
} from '@/common/chat/document/creation/creation';
import styles from './creation.module.css';

type Props = {
  selection: CreationSelection;
  models: CreationModel[];
  model: CreationModel;
  onChange: React.Dispatch<React.SetStateAction<CreationSelection>>;
  onManageLocal: (model: CreationModel) => void;
  inventoryError?: string;
  accountMedia?: ReturnType<typeof useAccountMedia>;
  files?: string[];
};

export default function CreationControls({
  selection,
  models,
  model,
  onChange,
  onManageLocal,
  inventoryError,
  accountMedia,
  files = [],
}: Props) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [configuring, setConfiguring] = useState<CreationModel>();
  const [saving, setSaving] = useState(false);
  const [message, contextHolder] = Message.useMessage();
  const empty = !models.length;
  const defaultRef = accountMedia?.defaultModel;
  const defaultId = defaultRef && accountMediaId(defaultRef.accountId, defaultRef.modelId);
  const saveChoice = async (id: string, done: () => void) => {
    if (saving) return;
    if (!accountMedia) {
      done();
      return;
    }
    setSaving(true);
    try {
      await accountMedia.setDefault(selection.kind, id);
      done();
    } catch {
      message.error(t('guid.creation.cloudSetup.saveFailed'));
    } finally {
      setSaving(false);
    }
  };
  const emptyLocal = empty && selection.source === 'local' && model.state === 'not-installed';
  const manage = () => {
    setOpen(false);
    if (selection.source === 'local') onManageLocal(model);
    else setConfiguring(model);
  };
  const Setup = configuring?.kind === 'video' ? CloudVideoSetup : CloudModelSetup;
  const customImage: CreationModel = {
    id: 'custom-image',
    name: '',
    kind: 'image',
    source: 'cloud',
    state: 'not-configured',
    available: false,
  };
  const modelName = (item: CreationModel) =>
    item.name ||
    t(
      emptyLocal
        ? 'guid.creation.noLocalModels'
        : `guid.creation.${item.source}${item.kind === 'image' ? 'Image' : 'Video'}`
    );
  const maxReferences = (item: CreationModel): number | undefined => {
    const media = item.accountMedia;
    if (!media?.image_input) return undefined;
    const budget = ACCOUNT_MEDIA_BUDGET[item.kind];
    const modeCap =
      item.kind === 'image'
        ? media.modes.includes('image_edit')
          ? budget.max_count
          : 0
        : media.modes.includes('multi_reference_video')
          ? budget.max_count
          : media.modes.includes('first_last_frame_to_video')
            ? 2
            : media.modes.includes('first_frame_to_video')
              ? 1
              : 0;
    return modeCap > 0 ? Math.min(media.image_input.max_count, budget.max_count, modeCap) : undefined;
  };
  const priceHint = (item: CreationModel): string | undefined => {
    const price = item.source === 'cloud' ? item.accountMedia?.price : undefined;
    if (!price) return undefined;
    const amount = formatCurrency(price.usd, 'USD', i18n.language, {
      currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: 0,
      ...(price.usd > 0 && price.usd < 0.000001 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 6 }),
    });
    const label = t(`guid.creation.media.price.${price.unit}`, { amount });
    return price.from === true ? t('guid.creation.media.price.from', { price: label }) : label;
  };
  const providerName = (item: CreationModel, detailed = false) => {
    const media = item.accountMedia;
    if (!media) {
      if (item.capabilities?.includes('image-to-video')) return t('guid.creation.media.modes.first_frame_to_video');
      return item.provider?.name;
    }
    const count = maxReferences(item);
    const labels =
      item.kind === 'image'
        ? media.modes.includes('image_edit') && count
          ? [
              t('guid.creation.media.modes.image_edit'),
              detailed && t('guid.creation.media.referenceCount', { count }),
            ].filter(Boolean)
          : []
        : [
            media.modes.includes('first_frame_to_video') && t('guid.creation.media.modes.first_frame_to_video'),
            media.modes.includes('first_last_frame_to_video') &&
              t('guid.creation.media.modes.first_last_frame_to_video'),
            media.modes.includes('multi_reference_video') &&
              count &&
              (detailed
                ? t('guid.creation.media.referenceCount', { count })
                : t('guid.creation.media.modes.multi_reference_video')),
          ].filter(Boolean);
    return [...labels, priceHint(item)].filter(Boolean).join(' · ') || undefined;
  };
  const stateName = (item: CreationModel): string => {
    if (item.source === 'cloud')
      return item.available && item.id === defaultId
        ? t('guid.creation.chatDefault')
        : t(`guid.creation.states.${item.state}`);
    if (['installed', 'downloaded', 'loadable', 'verified'].includes(item.state))
      return t('guid.creation.localStates.installed');
    if (item.state === 'not-installed') return t('guid.creation.localStates.notInstalled');
    if (['invalid', 'no-workflow'].includes(item.state)) return t('guid.creation.localStates.repair');
    return t(`guid.creation.states.${item.state}`);
  };
  const currentMaxReferences = maxReferences(model);
  const media = model.accountMedia;
  const listSeparator = t('guid.creation.media.listSeparator');
  const ratioHint =
    media && (media.kind === 'video' || media.modes.includes('image_edit')) && media.ratios.length
      ? t('guid.creation.media.ratios', { values: media.ratios.join(listSeparator) })
      : undefined;
  const resolutions = media?.sizes.filter((size) => !/\d\s*[x×]\s*\d/i.test(size)) ?? [];
  const sizeHint =
    media?.kind === 'video' && resolutions.length
      ? t('guid.creation.media.sizes', { values: resolutions.join('/') })
      : undefined;
  const hints =
    media && (media.kind === 'video' || media.modes.includes('image_edit') || media.price)
      ? [
          providerName(model, true),
          media.kind === 'video' &&
            media.duration &&
            (media.duration.min_seconds === media.duration.max_seconds
              ? t('guid.creation.media.fixedDuration', { seconds: media.duration.min_seconds })
              : t('guid.creation.media.duration', {
                  min: media.duration.min_seconds,
                  max: media.duration.max_seconds,
                })),
          ratioHint,
          sizeHint,
        ]
          .filter(Boolean)
          .join(' · ')
      : undefined;
  const imageCount = files.filter((file) =>
    imageExts.some((extension) => file.toLowerCase().endsWith(extension))
  ).length;
  const excessReferences = currentMaxReferences === undefined ? 0 : Math.max(0, imageCount - currentMaxReferences);
  const renderModel = (item: CreationModel) => (
    <Menu.Item
      key={item.id}
      disabled={saving || (item.source === 'cloud' && (item.state === 'unsupported' || item.state === 'unavailable'))}
      onClick={() => {
        if (item.source === 'cloud' && !item.available) {
          setOpen(false);
          setConfiguring(item);
          return;
        }
        void saveChoice(item.id, () => {
          onChange((previous) => ({
            ...previous,
            modelIds: { ...previous.modelIds, [`${selection.source}-${selection.kind}`]: item.id },
          }));
          setOpen(false);
          if (item.source === 'local' && !item.profileId && !item.available) onManageLocal(item);
        });
      }}
    >
      <span className={styles.menuCheck} aria-hidden='true'>
        {item.id === model.id && <Check theme='outline' size='14' />}
      </span>
      <span className={styles.menuModel} title={[modelName(item), providerName(item)].filter(Boolean).join(' · ')}>
        <span className={styles.modelName}>{modelName(item)}</span>
        {providerName(item) && <span className={styles.providerName}>{providerName(item)}</span>}
      </span>
      <span className={styles.state}>{stateName(item)}</span>
    </Menu.Item>
  );
  return (
    <>
      {contextHolder}
      <div className={styles.segment} role='group' aria-label={t('guid.creation.kind')}>
        {(['image', 'video'] as CreationKind[]).map((kind) => (
          <Button
            key={kind}
            type='text'
            size='small'
            aria-pressed={selection.kind === kind}
            className={selection.kind === kind ? styles.selected : undefined}
            onClick={() =>
              onChange((previous) => {
                const sources = { ...previous.sources, [previous.kind]: previous.source };
                return { ...previous, kind, sources, source: sources[kind] ?? previous.source };
              })
            }
          >
            {t(`guid.templateFilters.${kind}`)}
          </Button>
        ))}
      </div>
      <div className={styles.segment} role='group' aria-label={t('guid.creation.source')}>
        {(['local', 'cloud'] as CreationSource[]).map((source) => (
          <Button
            key={source}
            type='text'
            size='small'
            aria-pressed={selection.source === source}
            className={selection.source === source ? styles.selected : undefined}
            onClick={() =>
              onChange((previous) => ({
                ...previous,
                source,
                sources: { ...previous.sources, [previous.kind]: source },
              }))
            }
          >
            {t(`guid.creation.${source}`)}
          </Button>
        ))}
      </div>
      <Dropdown
        trigger='click'
        popupVisible={open}
        onVisibleChange={(visible) => {
          setOpen(visible);
          if (visible && selection.source === 'cloud') accountMedia?.refresh(false);
        }}
        position='bl'
        triggerProps={{ autoAlignPopupWidth: false, popupStyle: { maxWidth: 'calc(100vw - 24px)' } }}
        droplist={
          <Menu className={styles.menu} selectedKeys={empty ? [] : [model.id]}>
            {selection.source === 'local' && inventoryError && (
              <Menu.Item
                key='inventory-diagnostics'
                data-testid='creation-inventory-diagnostics'
                onClick={() => {
                  setOpen(false);
                  Modal.info({
                    title: t('guid.creation.inventoryIncomplete'),
                    content: (
                      <div>
                        <p>{t('guid.creation.inventoryIncompleteHint')}</p>
                        <pre className='whitespace-pre-wrap break-all text-12px select-text'>{inventoryError}</pre>
                      </div>
                    ),
                  });
                }}
              >
                <Info theme='outline' size='14' />
                {t('guid.creation.inventoryIncomplete')}
              </Menu.Item>
            )}
            {empty && (
              <Menu.Item key='empty' disabled aria-disabled='true'>
                {t(emptyLocal ? 'guid.creation.noLocalModelsHint' : `guid.creation.states.${model.state}`)}
              </Menu.Item>
            )}
            {accountMedia?.catalogState && (
              <Menu.ItemGroup key='account' title={t('settings.cloudAccount.title')}>
                {accountMedia.catalogState !== 'available' && accountMedia.catalogState !== 'unavailable' ? (
                  <Menu.Item key='account-status' disabled>
                    {t(
                      accountMedia.catalogState === 'empty'
                        ? 'guid.creation.noAccountModels'
                        : 'guid.creation.states.checking'
                    )}
                  </Menu.Item>
                ) : null}
                {models.filter((item) => item.id.startsWith('account-media:')).map(renderModel)}
                {accountMedia.catalogState !== 'checking' && (
                  <Menu.Item key='refresh-account' onClick={() => accountMedia.refresh()}>
                    {t(
                      accountMedia.catalogState === 'unavailable'
                        ? 'guid.creation.retryAccountModels'
                        : 'settings.cloudAccount.refreshCatalog'
                    )}
                  </Menu.Item>
                )}
              </Menu.ItemGroup>
            )}
            {models.filter((item) => !item.id.startsWith('account-media:')).map(renderModel)}
            {defaultRef && (
              <Menu.Item
                key='clear-chat-default'
                disabled={saving}
                onClick={() => {
                  void saveChoice('', () => setOpen(false));
                }}
              >
                {t('guid.creation.clearChatDefault')}
              </Menu.Item>
            )}
            <Menu.Item key='manage' className={styles.manageItem} onClick={manage}>
              <SettingConfig theme='outline' size='14' />
              {t(
                selection.source === 'local'
                  ? 'guid.creation.manageLocal'
                  : selection.kind === 'image' && !model.provider
                    ? 'guid.creation.addCustomImage'
                    : 'guid.creation.configureCloud'
              )}
            </Menu.Item>
            {selection.source === 'cloud' && selection.kind === 'image' && model.provider && (
              <Menu.Item
                key='add-image'
                onClick={() => {
                  setOpen(false);
                  setConfiguring(customImage);
                }}
              >
                <Plus theme='outline' size='14' />
                {t('guid.creation.addCustomImage')}
              </Menu.Item>
            )}
            {selection.source === 'cloud' && selection.kind === 'video' && model.id.startsWith('cloud-video:') && (
              <Menu.Item
                key='add-cloud'
                onClick={() => {
                  setOpen(false);
                  setConfiguring({
                    id: 'preset::cloud-video',
                    name: 'MiniMax H3',
                    kind: 'video',
                    source: 'cloud',
                    state: 'not-configured',
                    available: false,
                  });
                }}
              >
                <Plus theme='outline' size='14' />
                {t('guid.creation.addCloud')}
              </Menu.Item>
            )}
          </Menu>
        }
      >
        <Button
          type='text'
          size='small'
          className={styles.modelTrigger}
          aria-label={t('guid.creation.model')}
          data-testid='creation-model-selector'
          aria-expanded={open}
          title={[modelName(model), providerName(model)].filter(Boolean).join(' · ')}
        >
          <span className={styles.modelContent}>
            <Magic theme='outline' size='14' />
            <span className={styles.modelName}>{modelName(model)}</span>
            {!emptyLocal && <span className={styles.triggerState}>{stateName(model)}</span>}
            <Down theme='outline' size='14' strokeWidth={4} className={open ? styles.arrowOpen : styles.arrow} />
          </span>
        </Button>
      </Dropdown>
      {hints && (
        <div className={styles.capabilityHint} data-testid='creation-model-capabilities'>
          {hints}
        </div>
      )}
      {excessReferences > 0 && (
        <div className={styles.referenceLimit} role='status' data-testid='creation-reference-limit'>
          {t('guid.creation.media.referenceLimit', { count: currentMaxReferences, excess: excessReferences })}
        </div>
      )}
      {configuring && (
        <Setup
          model={configuring}
          onClose={() => setConfiguring(undefined)}
          onSaved={(id) => {
            void saveChoice(id, () => {
              onChange((previous) => ({
                ...previous,
                modelIds: { ...previous.modelIds, [`cloud-${configuring.kind}`]: id },
              }));
              setConfiguring(undefined);
            });
          }}
        />
      )}
    </>
  );
}
