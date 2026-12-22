/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ArrowCircleUp, ArrowRight, Attention, CheckOne, Download, Refresh } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import type { UpdateNotificationState } from '../updateNotificationState';
import styles from './UpdateNotificationCard.module.css';

type Status = Exclude<UpdateNotificationState['status'], 'idle'>;

const headings = {
  checking: 'update.checking',
  upToDate: 'update.upToDateTitle',
  available: 'update.availableTitle',
  downloading: 'update.downloadingTitle',
  downloaded: 'update.downloadCompleteTitle',
  'preparing-install': 'update.preparingInstall',
  success: 'update.downloadCompleteTitle',
  error: 'update.errorTitle',
  'installer-last-failure': 'update.installerLastFailure.title',
} as const;

const statusIcons = {
  checking: Refresh,
  upToDate: CheckOne,
  available: ArrowCircleUp,
  downloading: Download,
  downloaded: CheckOne,
  'preparing-install': Refresh,
  success: CheckOne,
  error: Attention,
  'installer-last-failure': Attention,
};

type SummaryProps = React.PropsWithChildren<{
  status: Status;
  currentVersion: string;
  version: string;
}>;

export const UpdateSummary = ({ status, currentVersion, version, children }: SummaryProps) => {
  const { t } = useTranslation();
  const Icon = statusIcons[status];
  const target =
    status === 'downloading' ||
    status === 'available' ||
    status === 'downloaded' ||
    status === 'preparing-install' ||
    status === 'success'
      ? version
      : '';
  const current = status === 'upToDate' || (target && currentVersion !== target) ? currentVersion : '';

  return (
    <div className={styles.header} data-status={status}>
      <span className={styles.icon} aria-hidden='true'>
        <Icon size={21} strokeWidth={3} />
      </span>
      <div className={styles.heading}>
        <div className={styles.title}>{t(headings[status])}</div>
        {(current || target) && (
          <div className={styles.versions} dir='ltr'>
            {current && <bdi>{current}</bdi>}
            {current && target && <ArrowRight size={14} aria-hidden='true' />}
            {target && <bdi className={styles.target}>{target}</bdi>}
          </div>
        )}
      </div>
      {children}
    </div>
  );
};

export const InstallGuidance = ({ preparing }: { preparing?: boolean }) => {
  const { t } = useTranslation();
  return (
    <div className={styles.guidance}>
      {!preparing && <div>{t('update.sidebarWaitingForIdle')}</div>}
      <div>{t('update.installWarning')}</div>
    </div>
  );
};
