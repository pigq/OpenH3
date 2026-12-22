import React, { useContext, useEffect, useRef, useState } from 'react';
import { Button, Input, Select } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { CloudAccountData, CloudAccountRequest, CloudTopupOrders } from '@/common/types/platform/cloudAccount';
import { useCloudAccount } from '../../Provider';
import { Panel, ReadState } from '../Wallet';
import { useCloudRead } from '../useCloudRead';
import { faceValue, OrderDetails, withoutCheckout, usePaymentLabel, type OwnedOrder } from './Terms';
import { Plus, Refresh, Right, Search } from '@icon-park/react';
import { MaskToggle, MoneyVisibility, PageSize, Sheet } from '../Display/Controls';
import { shortTime } from '../format';
import s from '../Display/Billing.module.css';

const isOrders = (data: CloudAccountData): data is CloudTopupOrders => !!data && 'next_before_id' in data;
type Filters = Extract<CloudAccountRequest, { operation: 'topupOrders' }>['input'];
type OrderProps = { onOpen: () => void; activeOrder?: OwnedOrder; hasIntent: boolean; checkoutVisible: boolean };
/** Keep account changes from reusing filters and receipts from the previous owner. */
export function Orders(props: OrderProps) {
  const cloud = useCloudAccount();
  return <History key={cloud.scope} {...props} />;
}
function History({ onOpen, activeOrder, hasIntent, checkoutVisible }: OrderProps) {
  const { hidden } = useContext(MoneyVisibility);
  const paymentLabel = usePaymentLabel();
  const [selected, setSelected] = useState<string>();
  const cloud = useCloudAccount();
  const { t, i18n } = useTranslation();
  const [orderId, setOrderId] = useState('');
  const [status, setStatus] = useState<Filters['status']>('');
  const [filters, setFilters] = useState<Filters>({ page_size: 20 });
  const orders = useCloudRead({ operation: 'topupOrders', input: filters }, isOrders);
  useEffect(() => {
    if (orders.data)
      cloud.refreshBilling(orders.data.items.filter((order) => order.status === 'paid').map((order) => order.order_id));
  }, [orders.data, cloud.scope, cloud.refreshBilling]);
  // Re-read history once after checkout closes or its payment state changes in the background.
  const refreshed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (checkoutVisible || !activeOrder) return;
    const key = activeOrder.order_id + ':' + activeOrder.status;
    if (refreshed.current === key) return;
    refreshed.current = key;
    orders.refresh();
  }, [checkoutVisible, activeOrder, orders.refresh]);
  const valid = new TextEncoder().encode(orderId).length <= 64;
  const apply = () => {
    if (valid)
      setFilters({
        page_size: filters.page_size,
        ...(orderId ? { order_id: orderId } : {}),
        ...(status ? { status } : {}),
      });
  };
  const rows =
    orders.data?.items.map((order) =>
      activeOrder?.order_id === order.order_id && activeOrder.status === 'paid' ? activeOrder : withoutCheckout(order)
    ) ?? [];
  const detail = rows.find((order) => order.order_id === selected);
  return (
    <Panel title='ownedOrders'>
      <div className={s.toolbar}>
        <div className={s.inline}>
          <Select
            className={s.select}
            value={status}
            aria-label={t('settings.cloudAccount.orderStatus')}
            onChange={setStatus}
          >
            {(['', 'pending', 'paid', 'failed', 'expired'] as const).map((value) => (
              <Select.Option key={value} value={value}>
                {t(`settings.cloudAccount.order_${value || 'all'}`)}
              </Select.Option>
            ))}
          </Select>
          <Input
            className={s.lookup}
            prefix={<Search />}
            allowClear
            aria-label={t('settings.cloudAccount.orderId')}
            placeholder={t('settings.cloudAccount.orderId')}
            value={orderId}
            onChange={setOrderId}
            onPressEnter={apply}
          />
          <Button disabled={!valid} onClick={apply}>
            {t('settings.cloudAccount.applyOrderFilters')}
          </Button>
        </div>
        <div className={s.inline}>
          <MaskToggle />
          <Button
            size='small'
            type='text'
            aria-label={t('settings.cloudAccount.refreshOrders')}
            icon={<Refresh />}
            onClick={orders.refresh}
          />
          <Button type='primary' icon={<Plus />} onClick={onOpen}>
            {t(hasIntent ? 'settings.cloudAccount.currentPurchase' : 'settings.cloudAccount.topUp')}
          </Button>
        </div>
      </div>
      <ReadState loading={orders.loading} failed={orders.failed} hasData={!!orders.data} />
      {orders.data &&
        (rows.length ? (
          <div className={s.table}>
            <div className={`${s.columns} ${s.order}`}>
              <span>{t('settings.cloudAccount.createdAt')}</span>
              <span>{t('settings.cloudAccount.orderId')}</span>
              <span>{t('settings.cloudAccount.paymentMethod')}</span>
              <span className={s.end}>{t('settings.cloudAccount.purchaseAmount')}</span>
              <span className={s.end}>{t('settings.cloudAccount.paidMoney')}</span>
              <span className={s.end}>{t('settings.cloudAccount.status')}</span>
            </div>
            {rows.map((order) => (
              <Button
                type='text'
                key={order.order_id}
                className={`${s.row} ${s.order}`}
                onClick={() => setSelected(order.order_id)}
              >
                <span className={s.time}>{shortTime(order.created_at, i18n?.language)}</span>
                <bdi className={`${s.ellipsis} ${s.orderId}`} title={order.order_id}>
                  {order.order_id}
                </bdi>
                <span className={s.payment}>{paymentLabel(order.payment_method)}</span>
                <bdi className={s.faceAmount}>
                  <span className={s.compactLabel}>{t('settings.cloudAccount.purchaseAmount')} </span>
                  {hidden ? '••••' : faceValue(order)}
                </bdi>
                <bdi className={s.paidAmount}>
                  <span className={s.compactLabel}>{t('settings.cloudAccount.paidMoney')} </span>
                  {hidden ? '••••' : order.status === 'paid' ? `${order.payable_money} ${order.currency}` : '—'}
                </bdi>
                <span className={s.status} data-order={order.status}>
                  {t(`settings.cloudAccount.order_${order.status}`)}
                </span>
                <Right className={s.chevron} size={14} />
              </Button>
            ))}
          </div>
        ) : (
          <div className={s.empty}>{t('settings.cloudAccount.emptyOrders')}</div>
        ))}
      <div className={s.toolbar}>
        <PageSize
          label={t('settings.cloudAccount.orderPageSize')}
          value={filters.page_size ?? 20}
          max={50}
          onChange={(page_size) => setFilters(({ before_id: _cursor, ...original }) => ({ ...original, page_size }))}
        />
        <div className={s.inline}>
          <Button
            size='small'
            disabled={!filters.before_id}
            onClick={() => setFilters(({ before_id: _cursor, ...original }) => original)}
          >
            {t('settings.cloudAccount.firstOrders')}
          </Button>
          <Button
            size='small'
            disabled={orders.loading || orders.failed || !orders.data?.has_more || !orders.data.next_before_id}
            onClick={() => {
              if (orders.data?.has_more) setFilters({ ...filters, before_id: orders.data.next_before_id });
            }}
          >
            {t('settings.cloudAccount.moreOrders')}
          </Button>
        </div>
      </div>
      {detail && (
        <Sheet title={t('settings.cloudAccount.orderDetails')} onClose={() => setSelected(undefined)}>
          <div className={s.actions}>
            <MaskToggle />
          </div>
          <OrderDetails order={detail} hidden={hidden} />
        </Sheet>
      )}
    </Panel>
  );
}
