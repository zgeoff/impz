import type { MoveStatus } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import type { MoveClaims } from '../../features/moves/move-claims';
import { MOVE_START_KIND } from '../../features/moves/move-start-kind';
import { readMoveStartClaimKey } from '../../platform/db/build-move-start-claim-key';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { readMoveTicket } from '../../platform/db/read-move-ticket';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import type { LiveGuard } from '../../platform/db/types';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { abortTicketedImp } from './abort-ticketed-imp';
import { buildMoveStatus } from './build-move-status';
import type { SendTickets } from './create-send-tickets';
import { removeMarkOrAbortTicket, removeUnticketedMark } from './remove-unticketed-mark';
import { requireNoUnmarkedStart } from './require-no-unmarked-start';

export interface MoveSender {
  readonly readStatus: (target: ImpTarget) => Promise<MoveStatus>;

  // `guard` runs after the call reads the imp's move and before its first effect
  readonly abort: (target: ImpTarget, guard?: LiveGuard) => Promise<MoveStatus>;
  readonly recover: () => Promise<void>;
  readonly waitForRecovery: () => Promise<void>;
}

export interface MoveSenderDeps {
  readonly claims: Pick<MoveClaims, 'writeClaim'>;
  readonly db: ImpDatabase;

  // the sender's tickets, which hold the imps that they name
  readonly tickets: Pick<SendTickets, 'readImpTicket' | 'readStatusTicket' | 'abortTicket'>;
}

export function createMoveSender(deps: MoveSenderDeps): MoveSender {
  const readStatusOf = async (imp: ImpRecord): Promise<MoveStatus> => {
    const [ticket, received] = await Promise.all([
      deps.tickets.readStatusTicket(imp.id),
      imp.moveTicketId === null ? undefined : readMoveTicket(deps.db, imp.moveTicketId),
    ]);

    return buildMoveStatus({ imp, ticket, received });
  };

  const recovery: { last: Promise<void> } = { last: Promise.resolve() };

  // Clears the mark of an imp that a start marked and then left with no ticket, which no open
  // start owns any more. A start or a ticket that still holds the imp keeps it.
  const runRecover = async (): Promise<void> => {
    try {
      for (const imp of await listImps(deps.db)) {
        const move = toMoveClaim(imp.claim);

        if (
          move === null ||
          (move.phase !== 'orphan-start' && readMoveStartClaimKey(move.key) === null)
        ) {
          continue;
        }

        const isCleared = await removeUnticketedMark(deps, imp.id, move.key, { recovery: true });

        if (isCleared) {
          getImpdLogger('move')
            .with({ imp: imp.name })
            .info('a send that no start or ticket holds was unmarked after a restart');
        }
      }
    } catch (error) {
      getImpdLogger('move').warning('recovery after a restart failed: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  return {
    readStatus: async (target) => {
      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        return { state: null };
      }

      return readStatusOf(imp);
    },

    abort: async (target, guard) => {
      const starts = await readOpenOperations(deps.db, { kind: MOVE_START_KIND });
      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      const ticket = await deps.tickets.readImpTicket(imp.id);

      const move = toMoveClaim(imp.claim);

      await guard?.();

      if (
        ticket !== undefined &&
        (move?.key === `leaving/${ticket.id}` || move?.key === `gone/${ticket.id}`)
      ) {
        await abortTicketedImp(deps.tickets, imp, ticket, guard);
      } else if (
        move !== null &&
        (move.phase === 'orphan-start' ||
          move.phase === 'uncertain' ||
          readMoveStartClaimKey(move.key) !== null)
      ) {
        if (imp.state === 'running') {
          await requireNoUnmarkedStart(deps.db, imp, starts);
        }

        await removeMarkOrAbortTicket(deps, imp, move.key, guard);
      } else {
        await requireNoUnmarkedStart(deps.db, imp, starts);
      }

      const after = await readImpById(deps.db, imp.id);

      return readStatusOf(after ?? imp);
    },

    recover: () => {
      recovery.last = runRecover();

      return Promise.resolve();
    },
    waitForRecovery: () => recovery.last,
  };
}
