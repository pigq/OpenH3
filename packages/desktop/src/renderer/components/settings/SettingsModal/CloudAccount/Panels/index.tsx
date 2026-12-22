import React, { useEffect, useRef, useState } from 'react';
import { useCloudAccount } from '../Provider';
import { Tabs } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { WalletPanel } from './Wallet';
import { DevicesPanel } from './Devices';
import { RecentActivity, UsagePanel } from './Usage';
import { PurchasePanel } from './Purchase';
import { CatalogPanel } from './Display/Catalog';
import { MoneyVisibility } from './Display/Controls';
import s from './Display/Billing.module.css';
/** balanceRequest changes on every balance entry (account menu), even when the page is already open. */
export function ConnectedPanels({ balanceRequest }: { balanceRequest?: string }) {
  const { t } = useTranslation();
  const cloud = useCloudAccount();
  const [tab, setTab] = useState('overview');
  const [hidden, setHidden] = useState(false);
  const [topUp, setTopUp] = useState(false);
  const openPurchase = () => {
    setTab('purchase');
    setTopUp(true);
  };
  const cloudRef = useRef(cloud);
  cloudRef.current = cloud;
  const entered = useRef(false);
  useEffect(() => {
    // The provider outlives this page, so entering it must re-read a balance loaded earlier.
    if (entered.current || cloudRef.current.wallet) cloudRef.current.refreshBalance();
    entered.current = true;
    if (!balanceRequest) return;
    setTopUp(false);
    setTab('overview');
    const frame = window.requestAnimationFrame(() =>
      document.querySelector('[data-cloud-panel="wallet"]')?.scrollIntoView({ block: 'start' })
    );
    return () => window.cancelAnimationFrame(frame);
  }, [balanceRequest]);
  return (
    <MoneyVisibility.Provider value={{ hidden, toggle: () => setHidden((value) => !value) }}>
      <div className={s.account}>
        <Tabs
          activeTab={tab}
          onChange={setTab}
          lazyload
          destroyOnHide={false}
          animation={false}
          type='rounded'
          overflow='scroll'
        >
          <Tabs.TabPane key='overview' title={t('settings.cloudAccount.overviewTab')}>
            <WalletPanel onTopUp={openPurchase} />
            <RecentActivity onViewAll={() => setTab('activity')} />
          </Tabs.TabPane>
          <Tabs.TabPane key='activity' title={t('settings.cloudAccount.activityTab')}>
            <UsagePanel />
          </Tabs.TabPane>
          <Tabs.TabPane key='catalog' title={t('settings.cloudAccount.officialCatalog')}>
            <CatalogPanel />
          </Tabs.TabPane>
          <Tabs.TabPane key='purchase' title={t('settings.cloudAccount.purchaseTab')}>
            <PurchasePanel visible={topUp} onOpen={openPurchase} onClose={() => setTopUp(false)} />
          </Tabs.TabPane>
          <Tabs.TabPane key='devices' title={t('settings.cloudAccount.devicesTab')}>
            <DevicesPanel />
          </Tabs.TabPane>
        </Tabs>
      </div>
    </MoneyVisibility.Provider>
  );
}
