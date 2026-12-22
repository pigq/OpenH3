import React, { useState } from 'react';
import { Button, Input, Radio, Tooltip } from '@arco-design/web-react';
import { Help, Refresh, Right, Search } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { useAccountMediaDirectory } from '@/renderer/hooks/agent/useAccountMediaDirectory';
import { useCloudAccount } from '../../Provider';
import { Panel, ReadState, useSafeLabel } from '../Wallet';
import { ModelName, Pager, Sheet } from './Controls';
import { type CatalogEntry, PriceCells, PriceDetails, useCapabilities } from './Prices';
import s from './Billing.module.css';

const pageSize = 6;
const modelKey = (model: CatalogEntry) =>
  JSON.stringify([model.model_id, 'protocol' in model ? model.protocol : model.kind]);

/** Browse chat and media prices without changing the active model or creation defaults. */
export function CatalogPanel() {
  const { t } = useTranslation();
  const cloud = useCloudAccount();
  const [kind, setKind] = useState<'chat' | 'image' | 'video'>('chat');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string>();
  const chat = kind === 'chat';
  const media = useAccountMediaDirectory(true, !chat);
  const capabilities = useCapabilities();
  const label = useSafeLabel();
  const entries: CatalogEntry[] = chat
    ? (cloud.catalog?.models ?? [])
    : (media.catalog?.models.filter((item) => item.kind === kind) ?? []);
  const filter = query.trim().toLowerCase();
  const results = filter
    ? entries.filter(
        (item) => item.model_id.toLowerCase().includes(filter) || item.display_name.toLowerCase().includes(filter)
      )
    : entries;
  const current = Math.min(page, Math.max(1, Math.ceil(results.length / pageSize)));
  const visible = results.slice((current - 1) * pageSize, current * pageSize);
  const detail = selected && visible.find((item) => modelKey(item) === selected);
  const loading = chat ? !!cloud.catalogPending : media.loading;
  const failed = chat ? !!cloud.catalogFailed : media.unavailable;
  const unavailable = chat && cloud.catalog?.status === 'unavailable';
  const hasData = chat ? cloud.catalog?.status === 'available' : !!media.catalog;
  const grid = chat ? s.textPrice : s.mediaPrice;
  const unit = t('settings.cloudAccount.tokenPriceUnit');
  return (
    <Panel title='officialCatalog'>
      <div className={s.toolbar}>
        {media.active && (
          <Radio.Group
            type='button'
            value={kind}
            onChange={(v) => {
              setKind(v);
              setPage(1);
              setQuery('');
              setSelected(undefined);
            }}
          >
            <Radio value='chat'>{t('settings.cloudAccount.chat')}</Radio>
            <Radio value='image'>{t('guid.templateFilters.image')}</Radio>
            <Radio value='video'>{t('guid.templateFilters.video')}</Radio>
          </Radio.Group>
        )}
        <div className={s.inline}>
          <Input
            className={s.lookup}
            prefix={<Search />}
            allowClear
            aria-label={t('settings.cloudAccount.searchModel')}
            placeholder={t('settings.cloudAccount.searchModel')}
            value={query}
            onChange={(value) => {
              setQuery(value);
              setPage(1);
              setSelected(undefined);
            }}
          />
          <Button
            type='text'
            aria-label={t('settings.cloudAccount.refreshCatalog')}
            icon={<Refresh />}
            onClick={() => (chat ? void cloud.refreshCatalog() : media.refresh())}
          />
        </div>
      </div>
      <ReadState loading={loading} failed={failed || unavailable} hasData={hasData} />
      {chat && cloud.catalog?.reason && <span role='status'>{label(cloud.catalog.reason)}</span>}
      {hasData && (
        <>
          <div className={`${s.toolbar} ${s.note}`}>
            <span>
              {t('settings.cloudAccount.officialCatalog')} · {results.length}
            </span>
            {chat && (
              <Tooltip content={t('settings.cloudAccount.quoteNotice')}>
                <span>
                  {unit} <Help size={14} />
                </span>
              </Tooltip>
            )}
          </div>
          {!results.length ? (
            <div className={s.empty}>{t('settings.cloudAccount.noModels')}</div>
          ) : (
            <div className={s.table}>
              <div className={`${s.columns} ${grid}`}>
                <span>{t('settings.cloudAccount.model')}</span>
                <span>{t(chat ? 'settings.cloudAccount.inputs' : 'settings.cloudAccount.modes')}</span>
                {chat ? (
                  <>
                    <span className={s.end}>{t('settings.cloudAccount.inputPrice')}</span>
                    <span className={s.end}>{t('settings.cloudAccount.outputPrice')}</span>
                  </>
                ) : (
                  <span className={s.end}>{t('settings.cloudAccount.unitPrice')}</span>
                )}
              </div>
              {visible.map((item) => {
                const key = modelKey(item);
                return (
                  <Button type='text' key={key} className={`${s.row} ${grid}`} onClick={() => setSelected(key)}>
                    <span className={s.nameCell}>
                      <ModelName
                        model={item.model_id}
                        display={item.display_name}
                        provider={'provider' in item ? item.provider : undefined}
                      />
                      {'selection_unavailable_reason' in item && item.selection_unavailable_reason && (
                        <span className={s.caution}>{label(item.selection_unavailable_reason)}</span>
                      )}
                    </span>
                    <span className={s.capabilities}>{capabilities(item)}</span>
                    <PriceCells model={item} />
                    <Right size={14} className={s.chevron} />
                  </Button>
                );
              })}
            </div>
          )}
          <div className={s.toolbar}>
            <span className={s.note}>{t('settings.cloudAccount.quoteNotice')}</span>
            {results.length > pageSize && (
              <Pager page={current} hasMore={current * pageSize < results.length} onChange={setPage} />
            )}
          </div>
        </>
      )}
      {detail && (
        <Sheet title={t('settings.cloudAccount.modelDetails')} onClose={() => setSelected(undefined)}>
          <PriceDetails model={detail} />
        </Sheet>
      )}
    </Panel>
  );
}
