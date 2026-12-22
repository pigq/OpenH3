import React, { createContext, useContext, useId, useState } from 'react';
import { Button, Drawer, InputNumber, Message, Tooltip } from '@arco-design/web-react';
import { Copy, Left, LinkCloud, PreviewClose, PreviewOpen, Right } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { modelBrand } from './modelBrand';
import s from './Billing.module.css';

export const MoneyVisibility = createContext({ hidden: false, toggle: () => {} });

/** Toggle personal amounts across mounted tabs and detail sheets. */
export function MaskToggle() {
  const { t } = useTranslation();
  const { hidden, toggle } = useContext(MoneyVisibility);
  const label = t(hidden ? 'settings.cloudAccount.showAmounts' : 'settings.cloudAccount.hideAmounts');
  return (
    <Tooltip content={label}>
      <Button
        type='text'
        shape='circle'
        size='small'
        aria-label={label}
        icon={hidden ? <PreviewClose size={17} /> : <PreviewOpen size={17} />}
        onClick={toggle}
      />
    </Tooltip>
  );
}

/** Use the account label and an offline brand mark, retaining the model ID as fallback. */
export function ModelName({ model, display, provider }: { model: string; display?: string; provider?: string }) {
  const path = modelBrand(model, display, provider);
  const name = display || model;
  return (
    <span className={s.model} title={name}>
      <span className={s.mark} aria-hidden='true'>
        {path ? <img alt='' src={path} /> : <LinkCloud size={18} />}
      </span>
      <span className={s.ellipsis}>{name}</span>
    </span>
  );
}

/** Commit typed sizes on Enter or blur to avoid fetching intermediate pages. */
export function PageSize({
  value,
  max,
  label,
  onChange,
}: {
  value: number;
  max: number;
  label: string;
  onChange: (size: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  const id = useId();
  const commit = () => {
    if (!Number.isInteger(draft) || draft < 1 || draft > max) setDraft(value);
    else if (draft !== value) onChange(draft);
  };
  return (
    <label className={`${s.inline} ${s.note}`} htmlFor={id}>
      <span>{label}</span>
      <InputNumber
        size='small'
        className={s.size}
        id={id}
        value={draft}
        onChange={(next, reason) => {
          setDraft(next);
          if (reason === 'increase' || reason === 'decrease') onChange(next);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if ('key' in e && e.key === 'Enter') commit();
        }}
        min={1}
        max={max}
        precision={0}
      />
    </label>
  );
}

/** Navigate forward only when the server or filtered catalog has more entries. */
export function Pager({
  page,
  hasMore,
  onChange,
}: {
  page: number;
  hasMore: boolean;
  onChange: (next: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={s.pager}>
      <Button
        size='small'
        aria-label={t('settings.cloudAccount.previousPage')}
        disabled={page <= 1}
        onClick={() => onChange(page - 1)}
        icon={<Left />}
      />
      <span>
        {t('settings.cloudAccount.page')} {page}
      </span>
      <Button
        size='small'
        aria-label={t('settings.cloudAccount.nextPage')}
        disabled={!hasMore}
        onClick={() => onChange(page + 1)}
        icon={<Right />}
      />
    </div>
  );
}

/** Keep keyboard focus in the detail view until it is dismissed. */
export function Sheet({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <Drawer
      visible
      focusLock
      autoFocus
      width='min(438px, 100vw)'
      title={title}
      onCancel={onClose}
      footer={null}
      className={s.drawer}
    >
      <div className={s.sheet}>{children}</div>
    </Drawer>
  );
}

/** Show an exact identifier and copy it without altering its contents. */
export function Identifier({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  return (
    <div className={s.identifier}>
      {label}
      <div>
        <code>{value}</code>
        <Button
          type='text'
          size='small'
          aria-label={t('common.copy') + ' ' + label}
          icon={<Copy />}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              Message.success(t('common.copySuccess'));
            } catch {
              Message.error(t('common.copyFailed'));
            }
          }}
        />
      </div>
    </div>
  );
}
