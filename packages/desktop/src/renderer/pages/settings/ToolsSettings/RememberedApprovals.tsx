import { approval, auth } from '@/common/adapter/ipcBridge';
import { rememberedApprovalLabel } from '@/common/chat/approval/approvalTypes';
import { useAuthContextSafe } from '@/renderer/hooks/context/AuthContext';
import { Alert, Button, Skeleton } from '@arco-design/web-react';
import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';

const RememberedApprovals: React.FC = () => {
  const { t } = useTranslation();
  const headingId = useId();
  const authContext = useAuthContextSafe();
  const canResolveActor = !authContext || authContext.status === 'authenticated';
  const actor = useSWR(canResolveActor && !authContext?.user?.id ? 'approval-current-actor' : null, () =>
    auth.currentUser.invoke()
  );
  const actorId = canResolveActor ? authContext?.user?.id || actor.data?.id : undefined;
  const currentActorRef = useRef(actorId);
  currentActorRef.current = actorId;
  const { data, error, isLoading, mutate } = useSWR(actorId ? ['remembered-approvals', actorId] : null, () =>
    approval.list.invoke()
  );
  const [removingIds, setRemovingIds] = useState<Set<string>>(new Set());
  const removingRef = useRef(new Set<string>());
  const [removeError, setRemoveError] = useState(false);

  useEffect(() => {
    setRemoveError(false);
    if (!actorId) return;
    return approval.changed.on((event) => {
      if (event.user_id === actorId) void mutate();
    });
  }, [actorId, mutate]);

  const loadError = error || actor.error;

  const removeApproval = async (id: string) => {
    if (removingRef.current.has(id)) return;
    removingRef.current.add(id);
    setRemovingIds(new Set(removingRef.current));
    setRemoveError(false);
    try {
      await approval.remove.invoke({ id });
      await mutate((current) => current && { items: current.items.filter((item) => item.id !== id) }, {
        revalidate: false,
      });
    } catch {
      if (currentActorRef.current === actorId) setRemoveError(true);
    } finally {
      removingRef.current.delete(id);
      setRemovingIds(new Set(removingRef.current));
    }
  };

  return (
    <section
      className='px-12px md:px-32px py-24px bg-2 rd-12px border border-border-2'
      aria-labelledby={headingId}
      data-testid='remembered-approvals'
    >
      <h3 id={headingId} className='m-0 text-14px font-500 text-t-primary'>
        {t('settings.rememberedApprovals.title')}
      </h3>
      <p className='mt-8px mb-16px text-12px text-t-secondary'>{t('settings.rememberedApprovals.description')}</p>
      {loadError && (
        <Alert
          className='mb-12px'
          type='error'
          content={t('settings.rememberedApprovals.loadFailed')}
          action={
            <Button size='small' onClick={() => void (actorId ? mutate() : actor.mutate())}>
              {t('common.retry')}
            </Button>
          }
        />
      )}
      {removeError && (
        <Alert className='mb-12px' type='error' content={t('settings.rememberedApprovals.removeFailed')} />
      )}
      {isLoading || (!actorId && !loadError) ? (
        <div aria-busy='true' aria-label={t('common.loading')}>
          <Skeleton text={{ rows: 2 }} />
        </div>
      ) : data?.items.length ? (
        <ul className='m-0 p-0 list-none divide-y divide-border-2'>
          {data.items.map((item) => {
            const label = rememberedApprovalLabel(item.scope);
            return (
              <li key={item.id} className='flex items-center justify-between gap-12px py-10px'>
                <span className='min-w-0 break-words text-13px text-t-primary' style={{ overflowWrap: 'anywhere' }}>
                  {t(label.key, label.params)}
                </span>
                <Button
                  size='small'
                  className='shrink-0'
                  loading={removingIds.has(item.id)}
                  disabled={removingIds.has(item.id)}
                  onClick={() => void removeApproval(item.id)}
                >
                  {t('settings.rememberedApprovals.remove')}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : !loadError ? (
        <p className='m-0 text-13px text-t-secondary'>{t('settings.rememberedApprovals.empty')}</p>
      ) : null}
    </section>
  );
};

export default RememberedApprovals;
