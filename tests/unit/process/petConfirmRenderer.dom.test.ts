import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent } from '@testing-library/react';

const { api, callbacks } = vi.hoisted(() => ({
  callbacks: {
    add: undefined as ((data: unknown) => void) | undefined,
    update: undefined as ((data: unknown) => void) | undefined,
  },
  api: {
    respond: vi.fn(),
    dragStart: vi.fn(),
    dragEnd: vi.fn(),
    onThemeChange: vi.fn(),
    onConfirmationUpdate: vi.fn(),
    onConfirmationRemove: vi.fn(),
    onConfirmationAdd: vi.fn(),
  },
}));
vi.mock('@/renderer/utils/theme/applyTheme', () => ({ applyTheme: vi.fn() }));

beforeAll(async () => {
  document.body.innerHTML =
    '<div id="title"></div><div id="description"></div><div id="options"></div><div id="drag-handle"></div>';
  api.onConfirmationAdd.mockImplementation((callback: (data: unknown) => void) => {
    callbacks.add = callback;
  });
  api.onConfirmationUpdate.mockImplementation((callback: (data: unknown) => void) => {
    callbacks.update = callback;
  });
  Object.assign(window, { petConfirmAPI: api });
  await import('@/renderer/pet/petConfirmRenderer');
});

const confirmation = (manual: boolean) => ({
  id: 'generation-1',
  call_id: 'call-1',
  conversation_id: 'conv-1',
  description: 'Full trusted disclosure',
  options: [
    {
      value: 'proceed_once',
      label: 'Allow once',
      kind: 'allow_once',
      params: manual ? { manualInteraction: 'true' } : {},
    },
    {
      value: 'proceed_always',
      label: 'Allow always',
      kind: 'allow_always',
      params: manual ? { manualInteraction: 'true' } : {},
    },
    { value: 'cancel', label: 'Decline', kind: 'reject_once', params: manual ? { manualInteraction: 'true' } : {} },
  ],
});

describe('pet manual interaction guard', () => {
  beforeEach(() => {
    api.respond.mockClear();
    callbacks.add?.(confirmation(true));
  });

  it.each(['Enter', 'y', 'Y', 'a', 'A', '1'])('does not answer guarded requests with %s', (key) => {
    fireEvent.keyDown(document, { key });
    expect(api.respond).not.toHaveBeenCalled();
  });

  it('keeps an explicit once click and decline shortcut available', () => {
    fireEvent.click(document.querySelector('#options .option-btn')!);
    expect(api.respond).toHaveBeenCalledWith(expect.objectContaining({ data: 'proceed_once' }));
    api.respond.mockClear();
    callbacks.add?.(confirmation(true));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(api.respond).toHaveBeenCalledWith(expect.objectContaining({ data: 'cancel' }));
  });

  it('keeps the routine Enter action when the guard is absent', () => {
    callbacks.add?.(confirmation(false));
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(api.respond).toHaveBeenCalledWith(expect.objectContaining({ data: 'proceed_once' }));
  });

  it('keeps the manual interaction guard when live wire parameter keys are snake_case', () => {
    const card = confirmation(true);
    callbacks.add?.({
      ...card,
      options: card.options.map((option) => ({ ...option, params: { manual_interaction: 'true' } })),
    });
    fireEvent.keyDown(document, { key: 'Enter' });
    fireEvent.keyDown(document, { key: 'A' });
    expect(api.respond).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(api.respond).toHaveBeenCalledWith(expect.objectContaining({ data: 'cancel' }));
  });

  it('offers only decline for guarded consent and keeps its Escape hint accurate', () => {
    callbacks.add?.({
      ...confirmation(true),
      options: [{ value: 'reject', label: 'Decline', kind: 'reject_once', params: { manualInteraction: 'true' } }],
    });
    expect(document.querySelectorAll('#options .option-btn')).toHaveLength(1);
    expect(document.querySelector('#options .shortcut')).toHaveTextContent('Esc');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(api.respond).toHaveBeenCalledWith(expect.objectContaining({ data: 'reject' }));
  });

  it('restores a failed response through the existing update event and allows retry', () => {
    const option = () => document.querySelector('#options .option-btn')!;
    fireEvent.click(option());
    fireEvent.click(option());
    expect(api.respond).toHaveBeenCalledTimes(1);

    callbacks.update?.({ ...confirmation(true), description: 'Could not send the response. Please try again.' });
    expect(document.getElementById('description')).toHaveTextContent('Could not send the response. Please try again.');
    fireEvent.click(option());
    expect(api.respond).toHaveBeenCalledTimes(2);
    expect(api.respond).toHaveBeenLastCalledWith(
      expect.objectContaining({ msg_id: 'generation-1', data: 'proceed_once' })
    );
  });
});
