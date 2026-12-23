import React from 'react';
import { useTranslation } from 'react-i18next';
import type { CloudModel, CloudPriceQuote } from '@/common/types/platform/cloudAccount';
import type { AccountMediaCatalogAny } from '@/common/chat/document/creation/accountMedia';
import { useAccountMediaPrice } from '@/renderer/hooks/agent/useAccountMediaDirectory';
import { formatNumber } from '@/renderer/services/i18n/format';
import { Details, Field, useSafeLabel } from '../Wallet';
import { ModelName } from './Controls';
import s from './Billing.module.css';

export type MediaModel = AccountMediaCatalogAny['models'][number];
export type CatalogEntry = CloudModel | MediaModel;

/** Localize supported inputs and generation modes from the scoped directory. */
export function useCapabilities() {
  const { t } = useTranslation();
  const label = useSafeLabel();
  const separator = t('guid.creation.media.listSeparator');
  return (model: CatalogEntry) => {
    if ('quotes' in model) return model.input_capabilities.map(label).join(separator);
    if ('capabilities' in model)
      return model.capabilities.map((name) => t(`guid.comfy.workflows.tasks.${name}`)).join(separator);
    if (!('modes' in model)) return '';
    return model.modes
      .map((mode) =>
        mode === 'text_to_image'
          ? t('guid.comfy.workflows.tasks.text-to-image')
          : mode === 'text_to_video'
            ? t('guid.comfy.workflows.tasks.text-to-video')
            : t(`guid.creation.media.modes.${mode}`)
      )
      .join(separator);
  };
}

/** Only show a single rate if it represents the complete quote. */
export function PriceCells({ model }: { model: CatalogEntry }) {
  const { t } = useTranslation();
  const price = useAccountMediaPrice();
  if (!('quotes' in model))
    return (
      <span className={s.rate}>
        {price('price' in model ? model.price : undefined) ?? t('settings.cloudAccount.noPrice')}
      </span>
    );
  const quote = model.quotes.length === 1 ? model.quotes[0] : undefined;
  if (quote?.unit === 'USD_per_million_tokens')
    return (
      <>
        <span className={s.inputRate}>
          <span className={s.compactLabel}>{t('settings.cloudAccount.input')} </span>
          {quote.input !== undefined ? '$' + quote.input : '—'}
        </span>
        <span className={s.outputRate}>
          <span className={s.compactLabel}>{t('settings.cloudAccount.output')} </span>
          {quote.output !== undefined ? '$' + quote.output : '—'}
        </span>
      </>
    );
  return (
    <span className={s.rate}>
      {quote?.unit === 'USD_per_request' && quote.per_request !== undefined
        ? `$${quote.per_request} · ${t('settings.cloudAccount.request')}`
        : quote?.unit === 'USD_by_effective_expression'
          ? t('settings.cloudAccount.dynamic_expression')
          : model.quotes.length
            ? t('settings.cloudAccount.purchaseDetails')
            : t('settings.cloudAccount.noPrice')}
    </span>
  );
}

const priceKeys = [
  'input',
  'output',
  'cache_read',
  'cache_write',
  'cache_write_1h',
  'cache_write_12h',
  'per_request',
] as const;
function Quote({ quote }: { quote: CloudPriceQuote }) {
  const { t } = useTranslation();
  const label = useSafeLabel();
  const unit =
    quote.unit === 'USD_per_million_tokens'
      ? t('settings.cloudAccount.tokenPriceUnit')
      : quote.unit === 'USD_per_request'
        ? t('settings.cloudAccount.requestPriceUnit')
        : quote.unit === 'USD_by_effective_expression'
          ? t('settings.cloudAccount.dynamicPriceUnit')
          : t('settings.cloudAccount.unknown');
  const surcharges = quote.function_surcharges_usd_per_1000_calls;
  return (
    <section className={s.block}>
      <Field name='group'>{quote.group}</Field>
      <Field name='kind'>{label(quote.kind)}</Field>
      <Field name='unit'>{unit}</Field>
      {priceKeys.map(
        (key) =>
          quote[key] !== undefined && (
            <Field key={key} name={key}>
              {quote[key]}
            </Field>
          )
      )}
      <Details title='purchaseDetails'>
        <Field name='group_ratio'>{quote.group_ratio}</Field>
        <Field name='cache_write_mode'>{label(quote.cache_write_mode)}</Field>
        {quote.expression && <Field name='expression'>{quote.expression}</Field>}
        {quote.expression_semantics && <div className={s.note}>{t('settings.cloudAccount.expressionNotice')}</div>}
        {surcharges && (
          <Field name='function_surcharges_usd_per_1000_calls'>
            {Object.entries(surcharges).map(([name, amount]) => (
              <span key={name}>
                {name}: {amount}
              </span>
            ))}
          </Field>
        )}
        {quote.implied_search_usd_per_request !== undefined && (
          <Field name='implied_search_usd_per_request'>{quote.implied_search_usd_per_request} USD</Field>
        )}
        {quote.conditional_violation_surcharge && (
          <>
            <Field name='conditional_violation_surcharge'>{quote.conditional_violation_surcharge.usd} USD</Field>
            <div className={s.note}>{t('settings.cloudAccount.conditionNotice')}</div>
          </>
        )}
        <Field name='version'>{quote.version}</Field>
      </Details>
    </section>
  );
}

/** Explain the selected rate and any applicable group or cache terms. */
export function PriceDetails({ model }: { model: CatalogEntry }) {
  const { t, i18n } = useTranslation();
  const capabilities = useCapabilities();
  const label = useSafeLabel();
  const price = useAccountMediaPrice();
  return (
    <>
      <ModelName
        model={model.model_id}
        display={model.display_name}
        provider={'provider' in model ? model.provider : undefined}
      />
      <Field name='model'>{model.model_id}</Field>
      <Field name={'quotes' in model ? 'inputs' : 'modes'}>{capabilities(model)}</Field>
      {'quotes' in model ? (
        <>
          {model.selection_unavailable_reason && (
            <span role='status' className={s.caution}>
              {label(model.selection_unavailable_reason)}
            </span>
          )}
          <Field name='tools'>{t(`settings.cloudAccount.${model.supports_tools ? 'yes' : 'no'}`)}</Field>
          {model.context_limit === undefined ? (
            <Field name='contextAndOutput'>{t('settings.cloudAccount.managedPerModel')}</Field>
          ) : (
            <>
              <Field name='contextLimit'>{formatNumber(model.context_limit, i18n?.language)}</Field>
              <Field name='outputLimit'>{formatNumber(model.max_output_tokens, i18n?.language)}</Field>
            </>
          )}
          <Field name='protocol'>{model.protocol}</Field>
          <Field name='version'>{model.compatibility_version}</Field>
          {model.quotes.length === 0 && <span>{t('settings.cloudAccount.noPrice')}</span>}
          {model.quotes.map((quote, index) => (
            <Quote key={index} quote={quote} />
          ))}
        </>
      ) : (
        <>
          <Field name='unitPrice'>
            {price('price' in model ? model.price : undefined) ?? t('settings.cloudAccount.noPrice')}
          </Field>
          {'modes' in model && (
            <>
              {model.sizes.length > 0 && (
                <span>{t('guid.creation.media.sizes', { values: model.sizes.join(' / ') })}</span>
              )}
              {model.ratios.length > 0 && (
                <span>{t('guid.creation.media.ratios', { values: model.ratios.join(' / ') })}</span>
              )}
              {model.duration && (
                <span>
                  {model.duration.min_seconds === model.duration.max_seconds
                    ? t('guid.creation.media.fixedDuration', { seconds: model.duration.default_seconds })
                    : t('guid.creation.media.duration', {
                        min: model.duration.min_seconds,
                        max: model.duration.max_seconds,
                      })}
                </span>
              )}
              {model.image_input && (
                <span>{t('guid.creation.media.referenceCount', { count: model.image_input.max_count })}</span>
              )}
            </>
          )}
        </>
      )}
      <div className={s.note}>{t('settings.cloudAccount.quoteNotice')}</div>
    </>
  );
}
