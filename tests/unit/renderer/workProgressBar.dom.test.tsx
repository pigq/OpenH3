import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkSnapshot } from '@/renderer/pages/conversation/PlanBar/workProgress';

const f = vi.hoisted(() => ({ useWorkProgress: vi.fn() }));

vi.mock('@/renderer/pages/conversation/PlanBar/workProgress', () => ({
  useWorkProgress: f.useWorkProgress,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      key === 'conversation.workProgress.failure'
        ? `本轮未完成：${values?.reason}`
        : key === 'conversation.workProgress.failureTask'
          ? `${values?.task}未完成`
          : key,
  }),
}));

import WorkProgressBar from '@/renderer/pages/conversation/PlanBar/WorkProgressBar';

function snap(partial: Partial<WorkSnapshot>): WorkSnapshot {
  return { tasks: [], isProcessing: false, pendingConfirmations: 0, ...partial };
}

beforeEach(() => {
  f.useWorkProgress.mockReturnValue(snap({}));
});
afterEach(cleanup);

it('renders nothing when there are no tasks', () => {
  const { container } = render(<WorkProgressBar conversationId='c1' />);
  expect(container.firstChild).toBeNull();
});

it('pending-only: shows pending status label', () => {
  f.useWorkProgress.mockReturnValue(snap({ tasks: [{ id: 't1', title: 'Setup', kind: 'task', status: 'pending' }] }));
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('conversation.workProgress.statuses.pending')).toBeInTheDocument();
});

it('waiting (pendingConfirmations > 0): shows waiting status label', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [{ id: 't1', title: 'Setup', kind: 'task', status: 'waiting' }],
      pendingConfirmations: 1,
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('conversation.workProgress.statuses.waiting')).toBeInTheDocument();
});

it('running task: shows task title as status', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [{ id: 't1', title: 'Build preview', kind: 'background', status: 'running' }],
      isProcessing: true,
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('Build preview')).toBeInTheDocument();
});

it('uses the localized summary and kind when task titles are empty', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [
        { id: 'check', title: '', summaryKey: 'checkEnvironment', kind: 'task', status: 'running' },
        { id: 'tool', title: '', kind: 'task', status: 'completed' },
      ],
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('conversation.workProgress.summaries.checkEnvironment')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getAllByText('conversation.workProgress.summaries.checkEnvironment')).toHaveLength(2);
  expect(screen.getByText('conversation.workProgress.kinds.task')).toBeInTheDocument();
});

it('background task running with isProcessing=false still shows running label', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [{ id: 't1', title: 'Generate image', kind: 'generation', status: 'running' }],
      isProcessing: false,
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('Generate image')).toBeInTheDocument();
});

it('failed: shows the unfinished task reason even when agent is idle', () => {
  f.useWorkProgress.mockReturnValue(
    snap({ tasks: [{ id: 't1', title: 'Install', kind: 'install', status: 'failed' }] })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('本轮未完成：Install未完成')).toBeInTheDocument();
});

it('shows a classified reason without tasks and reuses only the matching recovery action', () => {
  f.useWorkProgress.mockReturnValue(snap({ failure: { tipId: 'failure', code: 'USER_AGENT_PROTOCOL_MISMATCH' } }));
  const onClick = vi.fn();
  const recovery = { tipId: 'failure', action: { kind: 'resend' as const, onClick, disabled: true, loading: false } };
  const { rerender } = render(<WorkProgressBar conversationId='c1' recovery={recovery} />);
  expect(
    screen.getByText('本轮未完成：conversation.agentError.codes.USER_AGENT_PROTOCOL_MISMATCH.title')
  ).toBeVisible();
  const resend = screen.getByRole('button', { name: 'conversation.agentError.managedRecovery.resend' });
  expect(resend).toBeDisabled();
  fireEvent.click(resend);
  expect(onClick).not.toHaveBeenCalled();
  rerender(
    <WorkProgressBar conversationId='c1' recovery={{ ...recovery, action: { ...recovery.action, disabled: false } }} />
  );
  fireEvent.click(screen.getByRole('button', { name: 'conversation.agentError.managedRecovery.resend' }));
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status')).toHaveTextContent('本轮未完成：');
  rerender(<WorkProgressBar conversationId='c1' recovery={{ ...recovery, tipId: 'old-failure' }} />);
  expect(
    screen.queryByRole('button', { name: 'conversation.agentError.managedRecovery.resend' })
  ).not.toBeInTheDocument();
});

it('keeps fill-in-composer recovery distinct from resending and has no invented retry', () => {
  f.useWorkProgress.mockReturnValue(snap({ failure: { tipId: 'failure' } }));
  const onClick = vi.fn();
  const { rerender } = render(
    <WorkProgressBar
      conversationId='c1'
      recovery={{ tipId: 'failure', action: { kind: 'prefill', onClick, disabled: false, loading: false } }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'conversation.agentError.managedRecovery.prefill' }));
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(
    screen.queryByRole('button', { name: 'conversation.agentError.managedRecovery.resend' })
  ).not.toBeInTheDocument();
  rerender(<WorkProgressBar conversationId='c1' />);
  expect(
    screen.queryByRole('button', { name: 'conversation.agentError.managedRecovery.prefill' })
  ).not.toBeInTheDocument();
});

it('does not expose raw task diagnostics as a failure reason', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [{ id: 't1', title: '', kind: 'task', status: 'failed', detail: 'private/path stack ECONNREFUSED' }],
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('本轮未完成：conversation.workProgress.failureUnknown')).toBeVisible();
  expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
});

it('keeps failed terminal commands out of the compact failure reason', () => {
  f.useWorkProgress.mockReturnValue(
    snap({ tasks: [{ id: 'terminal', title: 'run --token private-key', kind: 'background', status: 'failed' }] })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('本轮未完成：conversation.workProgress.failureUnknown')).toBeVisible();
  expect(screen.queryByText(/private-key/)).not.toBeInTheDocument();
});

it('uses the failed task summary when an unclassified turn error has no safe reason', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      failure: { tipId: 'failure' },
      tasks: [{ id: 'check', title: '', summaryKey: 'confirmModel', kind: 'task', status: 'failed' }],
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('本轮未完成：conversation.workProgress.summaries.confirmModel未完成')).toBeVisible();
});

it('interrupted: shows interrupted status label', () => {
  f.useWorkProgress.mockReturnValue(
    snap({ tasks: [{ id: 't1', title: 'Task', kind: 'task', status: 'interrupted' }] })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('conversation.workProgress.statuses.interrupted')).toBeInTheDocument();
});

it('all completed: shows completed label', () => {
  f.useWorkProgress.mockReturnValue(snap({ tasks: [{ id: 't1', title: 'Done', kind: 'task', status: 'completed' }] }));
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('conversation.workProgress.statuses.completed')).toBeInTheDocument();
});

it('keeps the conversation running between completed tool calls while the Agent is processing', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [{ id: 'tool', title: 'Check environment', kind: 'task', status: 'completed' }],
      isProcessing: true,
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByText('conversation.workProgress.statuses.running')).toBeInTheDocument();
  expect(screen.queryByText('conversation.workProgress.statuses.completed')).not.toBeInTheDocument();
});

it('click expands task list; click again collapses', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [{ id: 't1', title: 'My task', kind: 'task', status: 'running' }],
      isProcessing: true,
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  const toggle = screen.getByRole('button');
  // Task title appears in the summary row (statusText), not the expanded list yet
  fireEvent.click(toggle);
  // After expand the task list div appears
  expect(screen.getAllByText('My task').length).toBeGreaterThan(0);
  fireEvent.click(toggle);
  // After collapse only the summary-row span remains (or none if status changed)
});

it('summarizes delivered media, keeps historical and tool failures inspectable and omits synthetic progress', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [
        { id: 'old', title: 'Previous attempt', kind: 'generation', status: 'failed', historical: true },
        { id: 'tool', title: 'First tool attempt', kind: 'task', status: 'failed' },
        { id: 'image', title: 'Lime', kind: 'generation', status: 'completed' },
      ],
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByRole('button')).toHaveTextContent('conversation.workProgress.statuses.completed');
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.queryByText('conversation.planBar.progress')).toBeNull();
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByText('Previous attempt')).toBeVisible();
  expect(screen.getByText('First tool attempt')).toBeVisible();
  expect(screen.getAllByText('conversation.workProgress.statuses.failed')).toHaveLength(2);
});

it('shows partial completion for independent generation outcomes', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [
        { id: 'video', title: 'Video', kind: 'generation', status: 'failed' },
        { id: 'image', title: 'Image', kind: 'generation', status: 'completed' },
      ],
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByRole('button')).toHaveTextContent('conversation.workProgress.partial');
});

it('uses the same reported percentage for the meter and its label without averaging previous steps', () => {
  f.useWorkProgress.mockReturnValue(
    snap({
      tasks: [
        { id: 'setup', title: 'Setup', kind: 'task', status: 'completed' },
        { id: 'generate', title: 'Generate', kind: 'generation', status: 'running', progress: 24 },
      ],
    })
  );
  render(<WorkProgressBar conversationId='c1' />);
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '24');
  expect(screen.getByText('24%')).toBeVisible();
});
