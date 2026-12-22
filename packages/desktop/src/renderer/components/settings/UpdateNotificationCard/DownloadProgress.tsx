/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { Button, Progress } from '@arco-design/web-react';
import { Attention, CheckOne, Download } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { formatUpdateSize } from '../useUpdateNotificationController';
import {
  hasDownloadProgress,
  type UpdateNotificationProgress,
  type UpdateNotificationState,
} from '../updateNotificationState';
import styles from './UpdateNotificationCard.module.css';

export const DownloadProgress = ({ progress }: { progress: UpdateNotificationProgress }) => {
  const { t, i18n } = useTranslation();
  const { transferred, total, speed, percent } = progress;
  const measured = hasDownloadProgress(progress);
  return (
    <div className={styles.download}>
      <div
        className={styles.track}
        role='progressbar'
        aria-label={t('update.downloadingTitle')}
        aria-valuenow={measured ? percent : undefined}
      >
        <div className={styles.fill} style={measured ? { width: percent + '%' } : undefined} />
      </div>
      {(measured || transferred > 0 || speed) && (
        <div className={styles.figures}>
          {(total > 0 || transferred > 0) && (
            <bdi dir='ltr'>
              {formatUpdateSize(transferred, i18n.language)}
              {total > 0 && ' / ' + formatUpdateSize(total, i18n.language)}
            </bdi>
          )}
          {speed && (
            <bdi className={styles.speed} dir='ltr'>
              {speed}
            </bdi>
          )}
          {measured && <bdi className={styles.percent}>{percent}%</bdi>}
        </div>
      )}
    </div>
  );
};

export const MiniProgress = ({ state, restore }: { state: UpdateNotificationState; restore: () => void }) => {
  const { t } = useTranslation();
  const finished = state.status === 'downloaded';
  const failed = state.status === 'error';
  const measured = state.status === 'downloading' && hasDownloadProgress(state.progress);
  const Icon = finished ? CheckOne : failed ? Attention : Download;
  return (
    <Button
      type='text'
      shape='circle'
      data-testid='update-notification-mini-progress'
      data-mini-status={state.status}
      aria-label={t('update.restoreUpdateNotification')}
      title={t('update.restoreUpdateNotification')}
      className={styles.mini}
      onClick={restore}
    >
      {measured ? (
        <>
          <span aria-hidden='true' className={styles.ring}>
            <Progress
              type='circle'
              percent={state.progress.percent}
              width={44}
              strokeWidth={7}
              color='var(--primary)'
              trailColor='var(--bg-2)'
              showText={false}
            />
          </span>
          <bdi>{state.progress.percent}%</bdi>
        </>
      ) : (
        <Icon size={24} strokeWidth={3} />
      )}
    </Button>
  );
};
