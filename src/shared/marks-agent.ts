export type MarksAgentPlan = 'full' | 'default' | null;
export type MarksAgentStatus = {
  supported: boolean;
  installed: boolean;
  binaryVersion: string | null;
  packageVersion: string | null;
  availablePackageVersion: string | null;
  serviceState: string;
  serviceActive: boolean;
  serviceEnabled: boolean | null;
  hostId: string | null;
  loggedIn: boolean;
  inferenceCredentialPresent: boolean;
  inferencePlan: MarksAgentPlan;
  lastHeartbeatAt: number | null;
};

export type MarksAgentAction = 'install' | 'start' | 'stop' | 'enable' | 'disable' | 'logout';

export type MarksAgentLoginEvent =
  | { type: 'device-code'; userCode: string; expiresAt: number }
  | { type: 'approved'; hostId: string; hostAlias: string | null; inferenceCredentialPresent: boolean; inferencePlan: MarksAgentPlan }
  | { type: 'error'; code: string }
  | { type: 'cancelled' };

export function isMarksAgentLoginEvent(value: unknown): value is MarksAgentLoginEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (event.type === 'device-code') return typeof event.userCode === 'string' && /^[A-Z0-9]{4,12}(?:-[A-Z0-9]{4,12})?$/.test(event.userCode)
    && typeof event.expiresAt === 'number' && Number.isSafeInteger(event.expiresAt);
  if (event.type === 'approved') return typeof event.hostId === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(event.hostId)
    && (event.hostAlias === null || typeof event.hostAlias === 'string' && event.hostAlias.length <= 80)
    && typeof event.inferenceCredentialPresent === 'boolean'
    && (event.inferencePlan === 'full' || event.inferencePlan === 'default' || event.inferencePlan === null);
  if (event.type === 'error') return typeof event.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(event.code);
  return event.type === 'cancelled';
}
