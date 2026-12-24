import type { AccessGrant, ForbiddenReason, ImpState } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import { ImpdError, isImpdError } from './impd-error';

type ResourceKind =
  | 'imp'
  | 'image'
  | 'image alias'
  | 'checkpoint'
  | 'session'
  | 'service'
  | 'secret'
  | 'grant'
  | 'backup'
  | 'token'
  | 'ssh-key'
  | 'network'
  | 'oauth-client'
  | 'oauth-grant'
  | 'oauth-passkey'
  | 'database-copy'
  | 'trusted host'
  | 'operation';

export function buildNotFoundError(kind: ResourceKind, name: string) {
  return new ImpdError('NOT_FOUND', {
    message: `${kind} ${name} not found`,
    data: { kind, name },
  });
}

export function buildConflictError(kind: ResourceKind, name: string, message?: string) {
  return new ImpdError('CONFLICT', {
    message: message ?? `${kind} ${name} already exists`,
    data: { kind, name },
  });
}

export function buildIdChangedError(name: string, id: string) {
  return new ImpdError('CONFLICT', {
    message: `imp ${name} is no longer the imp with id ${id}`,
    data: { kind: 'imp', name, reason: 'id_changed' },
  });
}

export const NOT_BACKED_UP_REASON = 'created with backup off';

export function buildNotBackedUpError(name: string, refusal: string) {
  return new ImpdError('PRECONDITION_FAILED', {
    message: `imp ${name} is left out of backups (${NOT_BACKED_UP_REASON}): ${refusal}`,
  });
}

export function buildForbiddenError(
  message: string,
  reason: ForbiddenReason | null = null,
  closest?: AccessGrant | null,
) {
  // a refusal from decide() always carries both; the closest grant is left out for any other
  return reason === null && closest === undefined
    ? new ImpdError('FORBIDDEN', { message })
    : new ImpdError('FORBIDDEN', { message, data: { reason, closest: closest ?? null } });
}

export function buildInvalidStateError(
  state: ImpState,
  allowed: readonly ImpState[],
  action: string,
) {
  return new ImpdError('INVALID_STATE', {
    message: `cannot ${action} an imp that is ${state} (allowed: ${allowed.join(', ')})`,
    data: { state, allowed: [...allowed] },
  });
}

export function buildAgentOutdatedApiError(message: string) {
  return new ImpdError('AGENT_OUTDATED', { message });
}

export const MOVING_RETRY_AFTER_S = 30;

export function buildMovingError(name: string) {
  return new ImpdError('MOVING', {
    message: `${name} is moving between hosts; try again in ${String(MOVING_RETRY_AFTER_S)} s`,
    data: { retryAfterS: MOVING_RETRY_AFTER_S },
  });
}

export function isMovingError(error: unknown): error is ImpdError<'MOVING'> {
  return isImpdError(error, 'MOVING');
}

const PARKED_REASON = 'restore_open';

export function buildParkedError(name: string) {
  return new ImpdError('CONFLICT', {
    message: `a checkpoint restore of ${name} is not settled, and impd tries it again; only remove reaches the imp until it ends`,
    data: { kind: 'imp', name, reason: PARKED_REASON },
  });
}

export function isParkedError(error: unknown): boolean {
  return (
    isImpdError(error, 'CONFLICT') && isRecord(error.data) && error.data['reason'] === PARKED_REASON
  );
}

export function buildBuilderError(name: string) {
  return new ImpdError('PRECONDITION_FAILED', {
    message: `${name} is an image builder that impd made for one build; only remove reaches it`,
  });
}

export function buildRebootNeededError(name: string) {
  return new ImpdError('PRECONDITION_FAILED', {
    message: `the host needs a reboot: a kernel oops holds the disk of ${name}; reboot the host, then start it`,
  });
}

export function buildStoppingError() {
  return new ImpdError('SERVICE_UNAVAILABLE', { message: 'impd is stopping' });
}

export function buildLeaseNotHeldError(name: string, label: string) {
  return new ImpdError('LEASE_NOT_HELD', {
    message: `the caller holds no live lease ${label} on imp ${name}`,
  });
}
