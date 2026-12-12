import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  beginComfySelectionChange,
  useComfySelectionPending,
  getComfySelectionVersion,
  useComfySelectionVersion,
} from '@/renderer/pages/conversation/runtime/Creation/useComfySelectionPending';

describe('local profile selection gate', () => {
  it('keeps a conversation-specific change version after a batched binding completes', () => {
    const version = renderHook(() => useComfySelectionVersion('version-gate'));
    const before = getComfySelectionVersion('version-gate');
    act(() => {
      const finish = beginComfySelectionChange('version-gate');
      finish();
      finish();
    });
    expect(version.result.current).toBe(before + 1);
    expect(getComfySelectionVersion('unrelated-version-gate')).toBe(0);
  });
  it('blocks all views of one conversation until each pending selection completes', () => {
    const first = renderHook(() => useComfySelectionPending('conv-a'));
    const peer = renderHook(() => useComfySelectionPending('conv-a'));
    const other = renderHook(() => useComfySelectionPending('conv-b'));
    let done!: () => void;
    let donePeer!: () => void;
    act(() => {
      done = beginComfySelectionChange('conv-a');
      donePeer = beginComfySelectionChange('conv-a');
    });
    expect(first.result.current).toBe(true);
    expect(peer.result.current).toBe(true);
    expect(other.result.current).toBe(false);
    act(() => {
      done();
      done();
    });
    expect(first.result.current).toBe(true);
    act(() => donePeer());
    expect(peer.result.current).toBe(false);
  });
});
