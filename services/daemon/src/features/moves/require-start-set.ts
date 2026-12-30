import { readOpenOperations } from '@impz/durable';
import * as z from 'zod';
import {
  buildMoveStartClaimKey,
  readMoveStartClaimKey,
} from '../../platform/db/build-move-start-claim-key';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import type { MoveClaims } from './move-claims';
import { MOVE_START_KIND } from './move-start-kind';

const TicketProgress = z.object({ ticketId: z.string().optional() });

export function requireStartSet(
  db: ImpDatabase,
  start: Readonly<{ operationId: string; params: { impId: string } }>,
  ticketId: string,
) {
  return withImpTransaction(db, async (trx) => {
    const imp = await readImpById(trx, start.params.impId);

    if (
      imp === undefined ||
      toMoveClaim(imp.claim)?.key !== buildMoveStartClaimKey(start.operationId, ticketId)
    ) {
      throw new ImpdError('CONFLICT', { message: 'The move no longer holds its source imp.' });
    }

    const operations = await readOpenOperations(trx, { kind: MOVE_START_KIND });

    const otherStart = operations.some(
      (operation) =>
        operation.id !== start.operationId &&
        TicketProgress.safeParse(operation.result).data?.ticketId === ticketId,
    );

    const ticket = await readSendTicket(trx, ticketId);

    if (otherStart || ticket !== undefined) {
      throw new ImpdError('CONFLICT', {
        message: `Move ticket ${ticketId} is in use by another start.`,
      });
    }

    return imp;
  });
}

export function writeStartTicket(
  claims: Pick<MoveClaims, 'writeClaim'>,
  imp: ImpRecord,
  operationId: string,
  ticketId: string,
) {
  const before = buildMoveStartClaimKey(operationId);
  const after = buildMoveStartClaimKey(operationId, ticketId);

  return (trx: ImpTransaction) => claims.writeClaim(trx, imp, before, after);
}

export function readStartResolution(
  db: ImpDatabase,
  start: Readonly<{ operationId: string; params: { impId: string; issuer: string } }>,
  progress: Readonly<{ ticketId?: string | undefined; secretSha256?: string | undefined }>,
): Promise<'succeeded' | 'fail'> {
  const ticketId = progress.ticketId;

  if (ticketId === undefined) {
    return Promise.resolve('fail');
  }

  return withImpTransaction(db, async (trx) => {
    const ticket = await readSendTicket(trx, ticketId);
    const imp = await readImpById(trx, start.params.impId);

    const move = toMoveClaim(imp?.claim);
    const preparing = move === null ? null : readMoveStartClaimKey(move.key);

    return preparing?.operationId !== start.operationId &&
      ticket?.imp_id === start.params.impId &&
      ticket.peer_issuer === start.params.issuer &&
      ticket.secret_sha256 === progress.secretSha256
      ? 'succeeded'
      : 'fail';
  });
}
