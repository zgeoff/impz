import { isSameDigest } from '../../../platform/secrets/is-same-digest';
import { parseOpaqueToken } from '../../../platform/secrets/parse-opaque-token';
import type { OpaqueToken } from '../../../platform/secrets/parse-opaque-token';

export const MOVE_TICKET_HEADER = 'imp-move-ticket';
export const MOVE_TICKET_PREFIX = '';

export function isSameHash(leftItem: string, rightItem: string): boolean {
  return isSameDigest(Buffer.from(leftItem, 'hex'), Buffer.from(rightItem, 'hex'));
}

export function buildTicketHeader(ticket: string): Record<string, string> {
  return { [MOVE_TICKET_HEADER]: ticket };
}

export function readTicketHeader(request: Request): OpaqueToken | null {
  const header = request.headers.get(MOVE_TICKET_HEADER) ?? '';

  return parseOpaqueToken(MOVE_TICKET_PREFIX, header.trim());
}
