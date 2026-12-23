import type { MoveSetSent } from '@impz/api';
import { readTrustedIssuerByName } from '../../platform/db/list-trusted-issuers';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { ImpdError } from '../../platform/errors/impd-error';
import type { SetMoveStart } from './create-set-move-start';

interface SetMoveSendDeps {
  readonly db: ImpDatabase;
  readonly start: SetMoveStart['start'];

  // the setting that turns moves over sets on, which gates a new move and nothing under way
  readonly isEnabled: boolean;
  readonly wait: (durationMs: number) => Promise<void>;
}

const POLL_MS = 250;

export interface SetMoveSend {
  // Starts a move over a set to a trusted host, named by its issuer or by the name it was trusted under, and answers when the host has committed and the
  // sender's copy is gone. A dropped call leaves the move running, and `moves.status` shows it.
  readonly sendSet: (
    target: ImpTarget,
    to: string,
    guard?: () => Promise<unknown>,
  ) => Promise<MoveSetSent>;
}

export function createSetMoveSend(deps: Readonly<SetMoveSendDeps>): SetMoveSend {
  return {
    sendSet: async (target, to, guard) => {
      if (!deps.isEnabled) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: 'moves over sets are off here: set IMP_MOVE_SETS to true',
        });
      }

      await guard?.();

      const issuer = await resolveIssuer(deps.db, to);
      const started = await deps.start({ target, to: issuer });

      for (;;) {
        const ticket = await readSendTicket(deps.db, started.ticketId);

        if (ticket === undefined) {
          throw new ImpdError('CONFLICT', {
            message: `the move ${started.ticketId} left no record, so its outcome is unknown`,
          });
        }

        if (ticket.outcome === 'aborted') {
          throw new ImpdError('CONFLICT', {
            message: `the move was aborted, and the imp stays here (ticket ${started.ticketId})`,
          });
        }

        if (ticket.outcome === 'moved' && ticket.done_at !== null) {
          return { ticketId: started.ticketId, phase: 'committed' };
        }

        await deps.wait(POLL_MS);
      }
    },
  };
}

// A host key's issuer as it is, and a name as the issuer of the host that was trusted under it
async function resolveIssuer(db: ImpDatabase, to: string): Promise<string> {
  if (to.startsWith('host:')) {
    return to;
  }

  const host = await readTrustedIssuerByName(db, to);

  if (host === null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `${to} is not a trusted host here: run impz hosts trust with its key`,
    });
  }

  return host.issuer;
}
