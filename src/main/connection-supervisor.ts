import { SURFACE_IDS, type SurfaceId } from './mcp/surfaces.js';
import { CHAT_SLOTS, type ChatSlot } from '../shared/slots.js';
import type { TunnelHandle } from './tunnel/index.js';

/** A connection lease never changes owner, even when the selected slot changes. */
export type ConnectionPhase = 'OFF' | 'STARTING' | 'VERIFYING' | 'CONNECTED' | 'DRAINING' | 'RECOVERING' | 'ERROR';
export interface ConnectionLease {
  readonly slot: ChatSlot;
  readonly surface: SurfaceId;
  readonly generation: number;
  readonly routeToken: string;
  readonly setupProfileId: string;
  readonly phase: ConnectionPhase;
  readonly handshakeAt: number | null;
}

type MutableLease = {
  -readonly [K in keyof ConnectionLease]: ConnectionLease[K]
} & { handle: TunnelHandle | null; replacing: boolean };

const keyOf = (slot: ChatSlot, surface: SurfaceId): string => `${slot}:${surface}`;

/**
 * Authority for per-slot/per-surface connection epochs. Neither stale asynchronous
 * reports nor stale tunnel handles may modify a newer connection's lease.
 * Route token ownership remains in the listener; this class only fences admission.
 */
export class ConnectionSupervisor {
  private readonly live = new Map<string, MutableLease>();
  private readonly epochs = new Map<string, number>();

  snapshot(slot: ChatSlot, surface: SurfaceId): ConnectionLease | null {
    const lease = this.live.get(keyOf(slot, surface));
    if (!lease) return null;
    const { handle: _handle, replacing: _replacing, ...snapshot } = lease;
    return { ...snapshot };
  }

  begin(slot: ChatSlot, surface: SurfaceId, setupProfileId: string, routeToken: string): ConnectionLease {
    if (!CHAT_SLOTS.includes(slot) || !SURFACE_IDS.includes(surface)) {
      throw new Error('Unknown connection owner');
    }
    const key = keyOf(slot, surface);
    const prior = this.live.get(key);
    if (prior && prior.phase !== 'OFF') {
      throw new Error('Connection must drain before replacement');
    }
    if (!setupProfileId || !routeToken) throw new Error('Connection requires profile and route token');
    // A route token is bearer authority; it must never identify two live owners.
    for (const other of this.live.values()) {
      if (other !== prior && other.phase !== 'OFF' && other.routeToken === routeToken) {
        throw new Error('Route token is already bound to another connection');
      }
    }
    const generation = (this.epochs.get(key) ?? 0) + 1;
    this.epochs.set(key, generation);
    const lease: MutableLease = {
      slot, surface, generation, setupProfileId, routeToken,
      phase: 'STARTING', handshakeAt: null, handle: null, replacing: false
    };
    this.live.set(key, lease);
    return this.snapshot(slot, surface)!;
  }

  owns(lease: ConnectionLease): boolean {
    const current = this.live.get(keyOf(lease.slot, lease.surface));
    return current?.generation === lease.generation && current.routeToken === lease.routeToken &&
      current.setupProfileId === lease.setupProfileId &&
      current.phase !== 'OFF' && current.phase !== 'DRAINING' && current.phase !== 'ERROR';
  }

  verifying(lease: ConnectionLease): boolean {
    if (!this.owns(lease)) return false;
    this.live.get(keyOf(lease.slot, lease.surface))!.phase = 'VERIFYING';
    return true;
  }

  /** Only a native handshake for this exact lease may activate it. */
  confirmHandshake(lease: ConnectionLease, at: number): boolean {
    if (!this.owns(lease) || this.snapshot(lease.slot, lease.surface)?.phase !== 'VERIFYING' ||
        !Number.isFinite(at) || at <= 0) return false;
    const current = this.live.get(keyOf(lease.slot, lease.surface))!;
    current.handshakeAt = at;
    current.phase = 'CONNECTED';
    return true;
  }

  admit(slot: ChatSlot, surface: SurfaceId, generation: number, routeToken: string, setupProfileId: string): boolean {
    const current = this.live.get(keyOf(slot, surface));
    return current?.generation === generation && current.routeToken === routeToken &&
      current.setupProfileId === setupProfileId && current.phase === 'CONNECTED' && current.handshakeAt !== null;
  }

  async attach(lease: ConnectionLease, handle: TunnelHandle): Promise<boolean> {
    if (!this.owns(lease)) return false;
    const current = this.live.get(keyOf(lease.slot, lease.surface))!;
    const previous = current.handle;
    if (previous === handle) return true;
    if (current.replacing) return false;
    // A replacement is never published while the old transport can still serve
    // requests. On stop failure retain custody of the old handle and reject.
    current.replacing = true;
    try {
      if (previous) {
        await previous.stop();
        if (!this.owns(lease) || current.handle !== previous) return false;
      }
      if (!this.owns(lease) || current.handle !== previous) return false;
      current.handle = handle;
      return true;
    } finally {
      current.replacing = false;
    }
  }

  /** Revocation is synchronous, before any asynchronous tunnel stop begins. */
  revoke(lease: ConnectionLease): TunnelHandle | null {
    const current = this.live.get(keyOf(lease.slot, lease.surface));
    if (!current || current.generation !== lease.generation || current.routeToken !== lease.routeToken ||
        current.setupProfileId !== lease.setupProfileId) return null;
    if (!current || current.phase === 'DRAINING' || current.phase === 'OFF') return null;
    current.phase = 'DRAINING';
    current.handshakeAt = null;
    const handle = current.handle;
    current.handle = null;
    return handle;
  }

  retired(lease: ConnectionLease): boolean {
    const current = this.live.get(keyOf(lease.slot, lease.surface));
    if (!current || current.generation !== lease.generation || current.routeToken !== lease.routeToken ||
        current.setupProfileId !== lease.setupProfileId || current.phase !== 'DRAINING') return false;
    current.phase = 'OFF';
    return true;
  }

  failed(lease: ConnectionLease): boolean {
    if (!this.owns(lease)) return false;
    const current = this.live.get(keyOf(lease.slot, lease.surface))!;
    current.phase = 'ERROR';
    current.handshakeAt = null;
    return true;
  }

  recovering(lease: ConnectionLease): boolean {
    if (!this.owns(lease)) return false;
    const current = this.live.get(keyOf(lease.slot, lease.surface))!;
    current.phase = 'RECOVERING';
    current.handshakeAt = null;
    return true;
  }
}
