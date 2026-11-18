import { afterEach, expect, it, vi } from 'vitest';
import { clearSlotIngress, lastSlotIngressAt, noteSlotIngress, onSlotIngress } from '../src/main/slot-ingress.js';

afterEach(() => vi.restoreAllMocks());

it('tracks the last validated ingress by exact slot and MCP surface', () => {
  const listener = vi.fn();
  const dispose = onSlotIngress(listener);
  try {
    const at = Date.now() + 10;
    noteSlotIngress(2, 'core', at);
    expect(lastSlotIngressAt(2, 'core')).toBe(at);
    expect(lastSlotIngressAt(1, 'core')).not.toBe(at);
    expect(lastSlotIngressAt(2, 'desktop')).not.toBe(at);
    expect(listener).toHaveBeenCalledWith({ slot: 2, surface: 'core', at, requestId: null });
    clearSlotIngress(2);
    expect(lastSlotIngressAt(2, 'core')).toBeNull();
  } finally { dispose(); }
});
