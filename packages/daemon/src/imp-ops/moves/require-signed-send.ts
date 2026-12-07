import { formatImpRef } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildUnsignedSendError } from './build-unsigned-send-error';

// Refuses to act on a send that reached its target before moves were signed: it records no host
// to ask, so the target may hold a committed copy that this host cannot learn of.
export function requireSignedSend(
  imp: Readonly<Pick<ImpRecord, 'name' | 'project'>>,
  row:
    | Readonly<{ peer_url: string | null; ticket: string | null; peer_issuer: string | null }>
    | undefined,
): void {
  if (
    row === undefined ||
    row.peer_url === null ||
    row.ticket === null ||
    row.peer_issuer !== null
  ) {
    return;
  }

  throw new ImpdError('CONFLICT', {
    message: buildUnsignedSendError(imp.name),
    data: { kind: 'imp' as const, name: formatImpRef(imp) },
  });
}
