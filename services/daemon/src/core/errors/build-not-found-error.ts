import type { AccessGrant, ForbiddenReason } from '@impz/api';
import { ImpdError } from '../../platform/errors/impd-error';

export type ResourceKind =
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

export function buildStoppingError() {
  return new ImpdError('SERVICE_UNAVAILABLE', { message: 'impd is stopping' });
}
