import React, { useContext, useId, useMemo, useState } from 'react';
import { Button, DatePicker, Input, Select, Tooltip } from '@arco-design/web-react';
import { Info, Refresh, Right, Search } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { CloudAccountData, CloudAccountRequest, CloudUsage } from '@/common/types/platform/cloudAccount';
import { Field, Panel, ReadState, useSafeLabel } from './Wallet';
import { useCloudAccount } from '../Provider';
import { useCloudRead } from './useCloudRead';
import { formatNumber } from '@/renderer/services/i18n/format';
import { tokenTotal, formatAccountTime, ledgerAmount, shortTime, tokenCounts } from './format';
import { DEFAULT_USAGE_INPUT } from './freshness';
import { useDevices } from './Devices';
import { Identifier, MaskToggle, ModelName, MoneyVisibility, PageSize, Pager, Sheet } from './Display/Controls';
import s from './Display/Billing.module.css';

type Entry = NonNullable<CloudUsage['items']>[number];
type Filters = Extract<CloudAccountRequest, { operation: 'usage' }>['input'];
const isUsage = (data: CloudAccountData): data is CloudUsage => !!data && 'completeness' in data;
const bytes = (value: string) => new TextEncoder().encode(value).length;

const Ledger = React.memo(function Ledger({ rows, devices }: { rows: Entry[]; devices?: Map<string, string> }) {
  const { catalog } = useCloudAccount();
  const models = useMemo(() => new Map(catalog?.models.map((model) => [model.model_id, model])), [catalog]);
  const { t, i18n } = useTranslation();
  const locale = i18n?.language;
  const { hidden } = useContext(MoneyVisibility);
  const label = useSafeLabel();
  const [selected, setSelected] = useState<string>();
  const current = rows.find((item) => item.id === selected);
  const modelName = current && models.get(current.model);
  const detail = current && tokenCounts(current.prompt_tokens, current.completion_tokens, locale);
  const deviceName = (entry: Entry) => entry.device_id && (devices?.get(entry.device_id) || entry.device_id);
  const money = (entry: Entry) => (hidden ? '••••' : (ledgerAmount(entry.quota, entry.direction) ?? '—'));
  const rowStyle = devices ? s.fullUsage : s.usage;
  if (!rows.length) return <div className={s.empty}>{t('settings.cloudAccount.emptyUsage')}</div>;
  return (
    <>
      <div className={s.table}>
        <div className={`${s.columns} ${rowStyle}`}>
          <span>{t('settings.cloudAccount.time')}</span>
          <span>{t('settings.cloudAccount.model')}</span>
          <span>{t('settings.cloudAccount.kind')}</span>
          {devices && <span>{t('settings.cloudAccount.filterDevice')}</span>}
          <span className={s.end}>
            <Tooltip content={t('settings.cloudAccount.tokenHint')}>
              <span>
                {t('settings.cloudAccount.tokens')} <Info size={12} />
              </span>
            </Tooltip>
          </span>
          <span className={s.end}>{t('settings.cloudAccount.amountUsd')}</span>
        </div>
        {rows.map((item) => {
          const counts = tokenCounts(item.prompt_tokens, item.completion_tokens, locale);
          const credit = item.direction === 'credit';
          const style = credit ? s.credit : undefined;
          return (
            <Button type='text' className={`${s.row} ${rowStyle}`} key={item.id} onClick={() => setSelected(item.id)}>
              <span className={s.time} title={formatAccountTime(item.created_at, locale)}>
                {shortTime(item.created_at, locale)}
              </span>
              <ModelName
                model={item.model || label(item.kind)}
                display={models.get(item.model)?.display_name}
                provider={models.get(item.model)?.provider}
              />
              <span className={`${s.kind} ${style ?? ''}`}>{label(item.kind)}</span>
              {devices && (
                <span className={`${s.device} ${s.ellipsis}`} title={deviceName(item)}>
                  {deviceName(item) || '—'}
                </span>
              )}
              <span
                className={s.tokens}
                title={
                  counts
                    ? `${t('settings.cloudAccount.input')}: ${counts.input} · ${t('settings.cloudAccount.output')}: ${counts.output}`
                    : t('settings.cloudAccount.tokenHint')
                }
              >
                {counts?.total ?? '—'}
                <span className={s.compactLabel}> {t('settings.cloudAccount.tokens')}</span>
              </span>
              <bdi className={`${s.cost} ${style ?? ''}`}>{money(item)}</bdi>
              <Right size={14} className={s.chevron} />
            </Button>
          );
        })}
      </div>
      {current && (
        <Sheet title={t('settings.cloudAccount.usageDetails')} onClose={() => setSelected(undefined)}>
          <div className={s.toolbar}>
            <ModelName
              model={current.model || label(current.kind)}
              display={modelName?.display_name}
              provider={modelName?.provider}
            />
            <MaskToggle />
          </div>
          <div className={s.block}>
            <div className={s.toolbar}>
              <span>{label(current.kind)}</span>
              <bdi className={current.direction === 'credit' ? s.credit : s.emphasis}>{money(current)}</bdi>
            </div>
            {modelName?.display_name && modelName.display_name !== current.model && (
              <Field name='model'>{current.model}</Field>
            )}
            <Field name='createdAt'>{formatAccountTime(current.created_at, locale)}</Field>
            <Field name='direction'>{label(current.direction)}</Field>
            <Field name='filterDevice'>{deviceName(current)}</Field>
            {current.funding?.billing_source && (
              <Field name='billing_source'>{label(current.funding.billing_source)}</Field>
            )}
            {current.funding?.billing_preference && (
              <Field name='billingPreference'>{label(current.funding.billing_preference)}</Field>
            )}
            {current.funding?.subscription_id && <Field name='subscriptionId'>{current.funding.subscription_id}</Field>}
            {current.funding?.subscription_plan_id && (
              <Field name='subscription_plan_id'>{current.funding.subscription_plan_id}</Field>
            )}
          </div>
          <div className={s.block}>
            <Field name='tokens'>
              <strong>{detail?.total ?? '—'}</strong>
            </Field>
            {detail && (
              <>
                <Field name='input'>{detail.input}</Field>
                <Field name='output'>{detail.output}</Field>
              </>
            )}
            <span className={s.note}>{t('settings.cloudAccount.tokenHint')}</span>
          </div>
          {current.request_id && <Identifier label={t('settings.cloudAccount.requestId')} value={current.request_id} />}
          {current.device_id && deviceName(current) !== current.device_id && (
            <Identifier label={t('settings.cloudAccount.deviceId')} value={current.device_id} />
          )}
          <div className={s.note}>{t('settings.cloudAccount.noTaskAccounting')}</div>
        </Sheet>
      )}
    </>
  );
});

/** Filter server records without conflating page consumption with a task or a full bill. */
export function UsagePanel() {
  const { t, i18n } = useTranslation();
  const id = useId();
  const label = useSafeLabel();
  const devices = useDevices();
  const names = useMemo(() => new Map(devices.data?.items.map((item) => [item.id, item.label])), [devices.data]);
  const [filters, setFilters] = useState<Filters>({ ...DEFAULT_USAGE_INPUT });
  const [model, setModel] = useState('');
  const [device, setDevice] = useState('');
  const [range, setRange] = useState('all');
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);

  const valid =
    bytes(model) <= 256 &&
    bytes(device) <= 64 &&
    (range !== 'custom' ||
      (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= 0 && (!end || end >= start)));
  const usage = useCloudRead({ operation: 'usage', input: filters }, isUsage);
  const { catalog } = useCloudAccount();
  const apply = () => {
    if (!valid) return;
    const from =
      range === 'custom' ? start : range === 'all' ? 0 : Math.floor(Date.now() / 1000) - Number(range) * 86400;
    // The ledger API filters by model ID. Resolve unambiguous labels shown in the table.
    const query = model.trim();
    const matches = new Set(
      catalog?.models.filter((m) => m.display_name.toLowerCase() === query.toLowerCase()).map((m) => m.model_id)
    );
    const modelId = matches.size === 1 ? [...matches][0] : query;
    setFilters({
      page: 1,
      page_size: filters.page_size,
      ...(modelId ? { model: modelId } : {}),
      ...(device ? { device_id: device } : {}),
      ...(from ? { start_time: from } : {}),
      ...(range === 'custom' && end ? { end_time: end } : {}),
    });
  };
  const currentPage = filters.page ?? 1;
  const rows = usage.data?.items;
  // Sum only this page's consumption records. A refund can repeat the original request's counts.
  const total = useMemo(
    () =>
      rows?.reduce((sum, item) => {
        if (item.kind !== 'consume' || item.direction !== 'debit') return sum;
        return sum + (tokenTotal(item.prompt_tokens, item.completion_tokens) ?? BigInt(0));
      }, BigInt(0)) ?? BigInt(0),
    [rows]
  );
  return (
    <Panel title='usage'>
      <div className={s.toolbar}>
        <div className={`${s.inline} ${s.filters}`}>
          <Select className={s.select} value={range} onChange={setRange} aria-label={t('settings.cloudAccount.time')}>
            <Select.Option value='all'>{t('settings.cloudAccount.allTime')}</Select.Option>
            {['7', '30'].map((days) => (
              <Select.Option value={days} key={days}>
                {t('settings.cloudAccount.recentDays', { days })}
              </Select.Option>
            ))}
            <Select.Option value='custom'>{t('settings.cloudAccount.customTime')}</Select.Option>
          </Select>
          <Input
            className={s.search}
            prefix={<Search />}
            allowClear
            aria-label={t('settings.cloudAccount.filterModel')}
            placeholder={t('settings.cloudAccount.filterModel')}
            value={model}
            onChange={setModel}
            onPressEnter={apply}
          />
          <Select
            className={s.select}
            allowClear
            showSearch
            allowCreate
            value={device || undefined}
            onChange={(v) => setDevice(v ?? '')}
            aria-label={t('settings.cloudAccount.filterDevice')}
            placeholder={t('settings.cloudAccount.allDevices')}
          >
            {Array.from(names, ([value, name]) => (
              <Select.Option key={value} value={value}>
                {name}
              </Select.Option>
            ))}
          </Select>
          <Button disabled={!valid} onClick={apply}>
            {t('settings.cloudAccount.applyFilters')}
          </Button>
        </div>
        <div className={`${s.inline} ${s.summary}`}>
          {total > 0 && (
            <span className={s.pageTotal}>
              {t('settings.cloudAccount.pageTokens')} <strong>{formatNumber(total, i18n?.language)}</strong>
            </span>
          )}
          <MaskToggle />
          <Button
            size='small'
            type='text'
            aria-label={t('settings.cloudAccount.refresh')}
            onClick={usage.refresh}
            icon={<Refresh />}
          />
        </div>
      </div>
      {range === 'custom' && (
        <div className={s.inline}>
          <label htmlFor={`${id}-start`}>{t('settings.cloudAccount.startTime')}</label>
          <DatePicker
            inputProps={{ id: `${id}-start` }}
            showTime
            value={start ? start * 1000 : undefined}
            onChange={(_, date) => setStart(date ? date.unix() : 0)}
          />
          <label htmlFor={`${id}-end`}>{t('settings.cloudAccount.endTime')}</label>
          <DatePicker
            inputProps={{ id: `${id}-end` }}
            showTime
            value={end ? end * 1000 : undefined}
            onChange={(_, date) => setEnd(date ? date.unix() : 0)}
          />
        </div>
      )}
      <ReadState loading={usage.loading} failed={usage.failed} hasData={!!usage.data} />
      {usage.data && (
        <>
          {usage.data.reason && <span role='status'>{label(usage.data.reason)}</span>}
          {usage.data.status === 'unavailable' ? (
            <div className={s.empty}>{t('settings.cloudAccount.readFailed')}</div>
          ) : (
            <Ledger key={JSON.stringify(filters)} rows={rows ?? []} devices={names} />
          )}
          <div className={s.note}>
            <div>{t('settings.cloudAccount.noTaskAccounting')}</div>
            {usage.data.completeness !== 'committed_snapshot' && <div>{label(usage.data.completeness)}</div>}
          </div>
        </>
      )}
      <div className={s.toolbar}>
        <PageSize
          label={t('settings.cloudAccount.pageSize')}
          value={filters.page_size ?? 20}
          max={100}
          onChange={(page_size) => setFilters({ ...filters, page_size, page: 1 })}
        />
        {usage.data && (
          <Pager
            page={currentPage}
            hasMore={usage.data.has_more && currentPage < 1000000}
            onChange={(nextPage) => setFilters({ ...filters, page: nextPage })}
          />
        )}
      </div>
    </Panel>
  );
}
/** Reuse the first ledger page for the five latest entries on the overview. */
export function RecentActivity({ onViewAll }: { onViewAll: () => void }) {
  const { t } = useTranslation();
  const usage = useCloudRead({ operation: 'usage', input: DEFAULT_USAGE_INPUT }, isUsage);
  return (
    <Panel title='recentActivity'>
      <div className={s.toolbar}>
        <h3 className={s.title}>{t('settings.cloudAccount.recentActivity')}</h3>
        <Button size='small' type='text' onClick={onViewAll}>
          {t('settings.cloudAccount.viewAllActivity')} <Right size={14} />
        </Button>
      </div>
      <ReadState loading={usage.loading} failed={usage.failed} hasData={!!usage.data} />
      {usage.data &&
        (usage.data.status === 'unavailable' ? (
          <div className={s.empty}>{t('settings.cloudAccount.readFailed')}</div>
        ) : (
          <Ledger rows={usage.data.items?.slice(0, 5) ?? []} />
        ))}
      <div className={s.note}>
        <Info size={14} /> {t('settings.cloudAccount.noTaskAccounting')}
      </div>
    </Panel>
  );
}
