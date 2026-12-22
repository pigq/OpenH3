import React from 'react';
import { useTranslation } from 'react-i18next';
import type { CloudTopupOrder, CloudTopupQuote } from '@/common/types/platform/cloudAccount';
import { Field } from '../Wallet';
import { Identifier } from '../Display/Controls';
import s from '../Display/Billing.module.css';
import { formatAccountTime } from '../format';

export type OwnedOrder = Omit<CloudTopupOrder, 'checkout_url'>;
/** Only the checkout helper may retain a signed URL, in a transient closure. */
export function withoutCheckout(order: CloudTopupOrder): OwnedOrder {
  const { checkout_url: _url, ...safe } = order;
  return safe;
}
export const usePaymentLabel = () => {
  const { t } = useTranslation();
  return (method: string) =>
    method === 'alipay' || method === 'wxpay' ? t(`settings.cloudAccount.${method}`) : method;
};
/** Keep the face-value currency independent from the checkout currency. */
export function faceValue(quote: CloudTopupQuote) {
  return `${quote.amount} ${quote.amount_unit}`;
}

/** Render the original quote or paid order using its exact payable total. */
export function Terms({ quote, paid = false }: { quote: CloudTopupQuote; paid?: boolean }) {
  const paymentLabel = usePaymentLabel();
  return (
    <div className={s.block}>
      <Field name='purchaseAmount'>{faceValue(quote)}</Field>
      <Field name='paymentMethod'>{paymentLabel(quote.payment_method)}</Field>
      <Field name={paid ? 'paidMoney' : 'payableMoney'}>
        <strong>
          {quote.payable_money} {quote.currency}
        </strong>
      </Field>
    </div>
  );
}
/** Show a sanitized receipt without its transient checkout URL. */
export function OrderDetails({ order, hidden = false }: { order: OwnedOrder; hidden?: boolean }) {
  const { t, i18n } = useTranslation();
  const paymentLabel = usePaymentLabel();
  return (
    <div className={s.stack}>
      <Field name='status'>
        <span data-order={order.status}>{t(`settings.cloudAccount.order_${order.status}`)}</span>
      </Field>
      {hidden ? (
        <Field name='paymentMethod'>{paymentLabel(order.payment_method)}</Field>
      ) : (
        <Terms quote={order} paid={order.status === 'paid'} />
      )}
      <Field name='createdAt'>{formatAccountTime(order.created_at, i18n?.language)}</Field>
      {order.completed_at > 0 && (
        <Field name='completedAt'>{formatAccountTime(order.completed_at, i18n?.language)}</Field>
      )}
      {order.status === 'pending' && (
        <Field name='handoffStatus'>{t(`settings.cloudAccount.handoff_${order.handoff_status}`)}</Field>
      )}
      {order.status === 'pending' && order.handoff_expires_at > 0 && (
        <Field name='handoffExpiresAt'>{formatAccountTime(order.handoff_expires_at, i18n?.language)}</Field>
      )}
      <Identifier label={t('settings.cloudAccount.orderId')} value={order.order_id} />
    </div>
  );
}
