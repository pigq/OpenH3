/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import MarkdownView from '@/renderer/components/Markdown';
import { useFeedback } from '@/renderer/hooks/context/FeedbackContext';
import { isElectronDesktop } from '@/renderer/utils/platform';
import { Button, Modal } from '@arco-design/web-react';
import { Close, Minus } from '@icon-park/react';
import React from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { UpdateInstallConfirmation } from '../updateReadyState';
import { useUpdateNotificationController } from '../useUpdateNotificationController';
import { DownloadProgress, MiniProgress } from './DownloadProgress';
import { InstallGuidance, UpdateSummary } from './UpdateSummary';
import styles from './UpdateNotificationCard.module.css';

type Controller = ReturnType<typeof useUpdateNotificationController>;
type CardProps = Pick<Controller, 'state' | 'actions'>;

const ReleaseLog = ({ state, actions }: CardProps) => {
  const { t } = useTranslation();
  const [visible, setVisible] = React.useState(false);
  const notes = state.updateInfo?.body || state.autoUpdateInfo?.releaseNotes;
  return (
    <>
      <Button type='text' size='small' className={styles.logLink} onClick={() => setVisible(true)}>
        {t('update.releaseLog')}
      </Button>
      <Modal
        title={t('update.releaseLog')}
        visible={visible}
        onCancel={() => setVisible(false)}
        footer={null}
        className={styles.releaseModal}
        unmountOnExit
      >
        <div data-testid='update-release-log' className={styles.notes}>
          {state.releaseNotesStatus === 'loading' ? (
            <span role='status'>{t('update.releaseNotesLoading')}</span>
          ) : state.releaseNotesStatus === 'failed' ? (
            <>
              <span>{t('update.releaseNotesFailed')}</span>
              {state.releasePageUrl && (
                <Button type='text' size='small' onClick={actions.openReleasePage}>
                  {t('update.viewRelease')}
                </Button>
              )}
            </>
          ) : notes ? (
            <MarkdownView allowHtml>{notes}</MarkdownView>
          ) : (
            <span>{t('update.noReleaseNotes')}</span>
          )}
        </div>
      </Modal>
    </>
  );
};

const Actions = ({ state, actions }: CardProps) => {
  const { t } = useTranslation();
  const { openFeedback } = useFeedback();
  const later = <Button onClick={() => actions.dismiss('later')}>{t('update.later')}</Button>;
  switch (state.status) {
    case 'available':
      return (
        <>
          {later}
          <Button type='primary' onClick={actions.startDownload}>
            {state.autoUpdateAvailable
              ? t('update.downloadButton')
              : state.updateInfo?.recommendedAsset
                ? t('update.manualInstall')
                : t('update.goToRelease')}
          </Button>
        </>
      );
    case 'downloaded':
      return (
        <>
          {state.downloadPath ? later : <Button onClick={actions.minimize}>{t('update.minimize')}</Button>}
          <Button type='primary' onClick={actions.quitAndInstall}>
            {state.downloadPath ? t('update.openInstaller') : t('update.restartNow')}
          </Button>
        </>
      );
    case 'success':
      return (
        <>
          {later}
          <Button type='primary' onClick={actions.openFile}>
            {t('update.installNow')}
          </Button>
        </>
      );
    case 'error':
      return (
        <>
          {later}
          {state.releasePageUrl && <Button onClick={actions.openReleasePage}>{t('update.goToRelease')}</Button>}
          <Button type='primary' onClick={() => void actions.checkForUpdates()}>
            {t('common.retry')}
          </Button>
        </>
      );
    case 'installer-last-failure':
      return (
        <>
          {state.installerLastFailure?.logPath && (
            <Button onClick={actions.viewInstallerLastFailureLog}>{t('update.installerLastFailure.viewLog')}</Button>
          )}
          <Button
            onClick={() =>
              void openFeedback({
                module: 'installer-update',
                autoScreenshot: true,
                tags: { kind: 'app-cannot-be-closed', message: 'installer-last-failure' },
                extra: { installerLastFailure: state.installerLastFailure },
              })
            }
          >
            {t('settings.oneClickFeedback')}
          </Button>
          <Button type='primary' onClick={() => void actions.checkForUpdates()}>
            {t('update.installerLastFailure.retryUpdate')}
          </Button>
        </>
      );
    default:
      return null;
  }
};

const UpdateNotificationCard = () => {
  const { t } = useTranslation();
  const { state, versionLabel, actions } = useUpdateNotificationController();
  const { status } = state;
  if (!state.visible || status === 'idle') return null;
  if (state.presentation === 'mini') {
    return <MiniProgress state={state} restore={actions.restore} />;
  }

  const preparing = status === 'preparing-install';
  const failure = status === 'error' || status === 'installer-last-failure';
  const dismissible = status === 'installer-last-failure' || status === 'checking' || status === 'upToDate';
  return (
    <section
      data-testid='update-notification-card'
      className={'fixed end-24px bottom-24px ' + styles.card}
      role={preparing ? 'status' : undefined}
      aria-atomic={preparing || undefined}
    >
      <UpdateSummary status={status} currentVersion={state.currentVersion} version={versionLabel}>
        {status === 'available' && <ReleaseLog state={state} actions={actions} />}
        {status === 'downloading' && (
          <div className={styles.controls}>
            <Button
              type='text'
              size='small'
              icon={<Minus size={16} />}
              onClick={actions.minimize}
              aria-label={t('update.minimize')}
              title={t('update.minimize')}
            />
            {state.activeTask?.kind === 'manual' && (
              <Button
                type='text'
                size='small'
                icon={<Close size={15} />}
                onClick={actions.cancelDownload}
                aria-label={t('update.cancel')}
                title={t('update.cancel')}
              />
            )}
          </div>
        )}
        {dismissible && (
          <Button
            type='text'
            size='small'
            className={styles.dismiss}
            onClick={() => actions.dismiss('close')}
            aria-label={t('common.close')}
            icon={<Close size={15} />}
          />
        )}
      </UpdateSummary>

      {status === 'downloading' && <DownloadProgress progress={state.progress} />}
      {(preparing || (status === 'downloaded' && !state.downloadPath)) && <InstallGuidance preparing={preparing} />}
      {status === 'success' && <bdi className={styles.description}>{state.downloadPath}</bdi>}
      {failure && (
        <div className={styles.description} role='alert'>
          {status === 'error' ? state.errorMsg : t('update.installerLastFailure.description')}
        </div>
      )}
      {!preparing && status !== 'downloading' && status !== 'checking' && status !== 'upToDate' && (
        <div className={styles.actions}>
          <Actions state={state} actions={actions} />
        </div>
      )}
    </section>
  );
};

export default function UpdateNotification() {
  if (!isElectronDesktop()) return null;
  return (
    <>
      {createPortal(<UpdateNotificationCard />, document.body)}
      <UpdateInstallConfirmation />
    </>
  );
}
