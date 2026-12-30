import { readOpenOperations, readOperation } from '@impz/durable';
import * as z from 'zod';
import type { MoveClaims } from '../../features/moves/move-claims';
import { MOVE_START_KIND } from '../../features/moves/move-start-kind';
import { readMoveStartClaimKey } from '../../platform/db/build-move-start-claim-key';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import type { LiveGuard } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { abortTicketedImp } from './abort-ticketed-imp';
import type { SendTickets } from './create-send-tickets';

// Takes the imp's move mark off in the same transaction that finds no open send
// ticket for it, so a ticket that a start recorded meanwhile is never left open beside a cleared
// mark. Returns false, and writes nothing, when a ticket exists: the ticket owns the move then.
export function removeUnticketedMark(
  deps: Readonly<{ db: ImpDatabase; claims: Pick<MoveClaims, 'writeClaim'> }>,
  impId: string,
  key: string,
  options: Readonly<{ guard?: LiveGuard; recovery?: boolean }> = {},
): Promise<boolean> {
  return withImpTransaction(deps.db, async (trx) => {
    await options.guard?.(trx);

    if ((await readOpenSendTicket(trx, impId)) !== undefined) {
      return false;
    }

    if (options.recovery === true) {
      const starts = await readOpenOperations(trx, { kind: MOVE_START_KIND });

      if (starts.some((start) => start.targetId === impId)) {
        return false;
      }
    }

    const imp = await readImpById(trx, impId);

    if (imp?.claim === undefined) {
      return true;
    }

    const current = toMoveClaim(imp.claim);

    if (current === null || (current.key !== key && !matchesUnticketedStart(key, current.key))) {
      return false;
    }

    await deps.claims.writeClaim(trx, imp, current.key, null);

    return true;
  });
}

function matchesUnticketedStart(before: string, after: string): boolean {
  const previous = readMoveStartClaimKey(before);
  const current = readMoveStartClaimKey(after);

  return (
    previous !== null &&
    current !== null &&
    previous.operationId === current.operationId &&
    (previous.ticketId === undefined || previous.ticketId === current.ticketId)
  );
}

// Clears the imp's mark, or, when a start recorded its ticket after the caller's read, aborts that
// ticket, so a ticket never stays open beside a cleared mark.
export async function removeMarkOrAbortTicket(
  deps: Readonly<{
    db: ImpDatabase;
    claims: Pick<MoveClaims, 'writeClaim'>;
    tickets: Pick<SendTickets, 'readImpTicket' | 'abortTicket'>;
  }>,
  imp: ImpRecord,
  key: string,
  guard?: LiveGuard,
): Promise<void> {
  const options = guard === undefined ? {} : { guard };

  const isCleared = await removeUnticketedMark(deps, imp.id, key, options);

  if (isCleared) {
    return;
  }

  const landed = await deps.tickets.readImpTicket(imp.id);

  const start = readMoveStartClaimKey(key);
  const operation = start === null ? null : await readOperation(deps.db, start.operationId);

  const progress = z
    .object({ ticketId: z.string(), secretSha256: z.string() })
    .safeParse(operation?.result).data;

  const params = z
    .object({ impId: z.string(), issuer: z.string() })
    .safeParse(operation?.params).data;

  if (
    landed === undefined ||
    landed.id !== progress?.ticketId ||
    landed.secret_sha256 !== progress.secretSha256 ||
    (start?.ticketId !== undefined && landed.id !== start.ticketId) ||
    operation?.kind !== MOVE_START_KIND ||
    operation.targetId !== imp.id ||
    params?.impId !== imp.id ||
    landed.peer_issuer !== params.issuer
  ) {
    throw new ImpdError('CONFLICT', { message: 'The move changed before it could be aborted.' });
  }

  await abortTicketedImp(deps.tickets, imp, landed, guard);
}
