import type { BadgeProps } from '@arco-design/web-react';
import { Badge, Button, Message, Spin, Tooltip } from '@arco-design/web-react';
import { IconDown, IconRight } from '@arco-design/web-react/icon';
import { Checklist, Download, Right } from '@icon-park/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ipcBridge } from '@/common';
import { getAcpImageFileName } from '@/common/chat/acpToolCallOutput';
import type { NormalizedToolCall, NormalizedToolStatus, ToolMessage } from '@/common/chat/normalizeToolCall';
import { normalizeToolMessages, hasRunningToolMessages } from '@/common/chat/normalizeToolCall';
import LocalImageView from '@/renderer/components/media/LocalImageView';
import { downloadFileFromPath } from '@/renderer/utils/file/download';
import './MessageToolGroupSummary.css';

const statusToBadge = (status: NormalizedToolStatus): BadgeProps['status'] => {
  switch (status) {
    case 'completed':
      return 'success';
    case 'error':
      return 'error';
    case 'running':
      return 'processing';
    case 'canceled':
      return 'default';
    case 'pending':
    default:
      return 'default';
  }
};

const H3_STATUS_TOOL = 'openh3_h3_job_status';
const H3_GENERATE_TOOL = 'openh3_h3_generate_video';

function isH3StatusTool(item: NormalizedToolCall): boolean {
  return item.name.replace(/^aionui_/, 'openh3_') === H3_STATUS_TOOL;
}

function displayToolName(item: NormalizedToolCall, translate: (key: string) => string): string {
  const name = item.name.replace(/^aionui_/, 'openh3_');
  if (name === H3_STATUS_TOOL || name === H3_GENERATE_TOOL) return translate('conversation.h3Activity.title');
  return /^(?:openh3|aionui)_/.test(item.name) ? translate('conversation.toolLabels.openh3Tool') : item.name;
}

const ToolItemDetail: React.FC<{ item: NormalizedToolCall }> = ({ item }) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [fullItem, setFullItem] = useState<NormalizedToolCall | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const displayItem = fullItem ?? item;
  const displayName = displayToolName(displayItem, t);
  const hasDetail = displayItem.input || displayItem.output || item.truncated || item.imagePath;
  const [messageApi, messageContext] = Message.useMessage();
  const handleDownloadImage = useCallback(
    async (path: string) => {
      try {
        await downloadFileFromPath(path, getAcpImageFileName(path));
        messageApi.success(t('acp.image.download_success'));
      } catch (error) {
        console.error('[MessageToolGroupSummary] Failed to download image:', error);
        messageApi.error(t('acp.image.download_error'));
      }
    },
    [messageApi, t]
  );

  const loadFullItem = async () => {
    if (!item.truncated || fullItem || loadingFull || !item.conversationId || !item.messageId) return;
    setLoadingFull(true);
    setLoadError(false);
    try {
      const message = await ipcBridge.database.getConversationMessage.invoke({
        conversation_id: item.conversationId,
        message_id: item.messageId,
      });
      const next = normalizeToolMessages([message as ToolMessage]).find((candidate) => candidate.key === item.key);
      if (next) setFullItem(next);
    } catch {
      setLoadError(true);
    } finally {
      setLoadingFull(false);
    }
  };

  const toggleExpanded = () => {
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    if (nextExpanded) void loadFullItem();
  };

  return (
    <div className='flex flex-col'>
      {messageContext}
      <div className='flex flex-row color-#86909C gap-12px items-center'>
        <Badge status={statusToBadge(item.status)} className={item.status === 'running' ? 'badge-breathing' : ''} />
        <span
          className={
            'flex-1 min-w-0' +
            (expanded ? ' break-all' : ' truncate') +
            (hasDetail ? ' cursor-pointer hover:color-#4E5969' : '')
          }
          onClick={hasDetail ? toggleExpanded : undefined}
        >
          <span className='font-medium text-13px'>{displayName}</span>
          {displayItem.description &&
            displayItem.description !== displayItem.name &&
            !/^(?:openh3|aionui)_/.test(displayItem.name) && (
              <span className='m-l-4px opacity-80 text-13px'>{displayItem.description}</span>
            )}
        </span>
        {hasDetail && (
          <span className='flex-shrink-0 cursor-pointer hover:color-#4E5969 transition-colors' onClick={toggleExpanded}>
            {expanded ? <IconDown style={{ fontSize: 12 }} /> : <IconRight style={{ fontSize: 12 }} />}
          </span>
        )}
      </div>
      {expanded && hasDetail && (
        <div className='tool-detail-panel m-l-20px m-t-4px'>
          {loadingFull && <div className='tool-detail-label'>{t('conversation.toolLabels.loading')}</div>}
          {loadError && <div className='tool-detail-label'>{t('conversation.toolLabels.loadFailed')}</div>}
          {displayItem.input && (
            <div className='tool-detail-section'>
              <div className='tool-detail-label'>{t('conversation.toolLabels.input')}</div>
              <pre className='tool-detail-content'>{displayItem.input}</pre>
            </div>
          )}
          {displayItem.output && (
            <div className='tool-detail-section'>
              <div className='tool-detail-label'>{t('conversation.toolLabels.output')}</div>
              <pre className='tool-detail-content'>{displayItem.output}</pre>
            </div>
          )}
        </div>
      )}
      {item.imagePath && (
        <div className='group relative m-l-20px m-t-8px overflow-hidden rounded border bg-1 p-2 max-w-280px'>
          <LocalImageView
            src={item.imagePath}
            alt={getAcpImageFileName(item.imagePath)}
            className='max-w-full max-h-320px object-contain rounded'
          />
          <Tooltip content={t('acp.image.download')}>
            <Button
              aria-label={t('acp.image.download_aria')}
              className='!absolute end-10px top-10px !h-28px !w-28px !p-0 opacity-0 shadow-sm transition-opacity group-hover:opacity-90 focus:opacity-100'
              type='secondary'
              size='mini'
              shape='circle'
              icon={<Download theme='outline' size='14' />}
              onClick={() => void handleDownloadImage(item.imagePath)}
            />
          </Tooltip>
        </div>
      )}
    </div>
  );
};

const MessageToolGroupSummary: React.FC<{ messages: ToolMessage[]; embedded?: boolean }> = ({
  messages,
  embedded = false,
}) => {
  const { t } = useTranslation();
  const allTools = useMemo(() => normalizeToolMessages(messages), [messages]);
  const h3StatusCount = allTools.filter(isH3StatusTool).length;
  const tools = useMemo(() => allTools.filter((item) => !isH3StatusTool(item)), [allTools]);
  const hasRunning = hasRunningToolMessages(messages) && tools.some((item) => item.status === 'running');
  const [showMore, setShowMore] = useState(false);

  useEffect(() => {
    if (hasRunning) setShowMore(true);
  }, [hasRunning]);

  return (
    <div className='tool-group-summary'>
      {!embedded && (
        <div className='tool-group-summary__header' onClick={() => setShowMore(!showMore)}>
          <span className='tool-group-summary__icon'>
            {hasRunning ? <Spin size={12} /> : <Checklist theme='outline' size='14' />}
          </span>
          <span className='tool-group-summary__label'>
            {h3StatusCount > 0 && tools.length === 0
              ? `${t('conversation.h3Activity.title')} · ${h3StatusCount}`
              : `${t('conversation.toolLabels.viewSteps')}${tools.length > 0 ? ` · ${tools.length}` : ''}`}
          </span>
          {tools.length > 0 && (
            <span className={`tool-group-summary__arrow${showMore ? ' tool-group-summary__arrow--open' : ''}`}>
              <Right theme='outline' size='12' />
            </span>
          )}
        </div>
      )}
      {(embedded || showMore) && tools.length > 0 && (
        <div className='tool-group-summary__body'>
          {tools.map((item) => (
            <ToolItemDetail key={item.key} item={item} />
          ))}
        </div>
      )}
    </div>
  );
};

export default React.memo(MessageToolGroupSummary);
