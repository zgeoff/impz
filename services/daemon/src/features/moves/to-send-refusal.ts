import { match } from 'ts-pattern';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

// The refusal of a move as its caller reads it. The other host sends codes of its own, and a ticket
// keeps the reason of any failure, so a code that a client doesn't know becomes a conflict.
export function toSendRefusal(refused: Refused, name: string): Refused {
  return (
    match(refused.code)
      .with(
        'COLD',
        'DISK_FULL',
        'NEVER_WOKEN',
        'ON_NETWORK',
        'PEER_UNREACHABLE',
        'PRECONDITION_FAILED',
        'TOO_MANY_MOVES',
        'UNTRUSTED_HOST',
        (code) => buildRefused(code, refused.message),
      )

      // the target checks the signature of a call, and never the caller of this host
      .with('UNAUTHORIZED', () =>
        buildRefused('UNTRUSTED_HOST', `the target refused this host: ${refused.message}`),
      )

      // what this host refused with, before anything began
      .with(
        'BUSY',
        'FORBIDDEN',
        'HOOK_SILENT',
        'INVALID_STATE',
        'IN_USE',
        'LEASED',
        'MOVING',
        'NOT_FOUND',
        'PARKED',
        'SERVICE_UNAVAILABLE',
        'VM_ALIVE',
        () => refused,
      )
      .otherwise(() => buildRefused('CONFLICT', refused.message, { kind: 'imp', name }))
  );
}
