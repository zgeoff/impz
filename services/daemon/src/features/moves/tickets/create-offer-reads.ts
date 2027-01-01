import { match } from 'ts-pattern';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { TrustedIssuer } from '../trust/types';
import { ErrorSchema, NO_TICKET } from './constants';
import type { OfferFiles } from './create-offer-files';
import type { AdmitCall } from './create-receiver';
import { readOfferedIndex } from './read-offered-index';
import { readSendTicket } from './read-send-ticket';
import type { MoveIndex, SendTicket, TicketDeps } from './types';

interface WantedBlob {
  readonly digest: string;
  readonly fromByte: number;
}

export interface OfferReads {
  // whether the target reads a file of the ticket now
  readonly isRead: (ticket: string) => boolean;
  readonly readIndex: (
    ticket: string,
    peer: TrustedIssuer,
    admit: AdmitCall,
  ) => Promise<MoveIndex | Refused>;
  readonly openBlob: (
    ticket: string,
    wanted: WantedBlob,
    peer: TrustedIssuer,
    admit: AdmitCall,
  ) => Promise<AsyncIterable<Uint8Array> | Refused>;
}

// Lets the target of an offer read the files that the offer names, and nobody else. Each read says
// that the target is still there.
export function createOfferReads(
  deps: Pick<TicketDeps, 'tables' | 'transact'>,
  openBlob: OfferFiles['openBlob'],
): OfferReads {
  const counts = new Map<string, number>();

  const count = (ticket: string, change: 1 | -1): void => {
    const now = (counts.get(ticket) ?? 0) + change;

    if (now === 0) {
      counts.delete(ticket);
    } else {
      counts.set(ticket, now);
    }
  };

  const admitRead = (
    ticket: string,
    peer: TrustedIssuer,
    admit: AdmitCall,
  ): Promise<MoveIndex | Refused> =>
    deps.transact<MoveIndex>(async (trx, atMs) => {
      const denied = await admit(trx, atMs);

      if (denied !== null) {
        return denied;
      }

      const row = await readSendTicket(deps.tables, ticket, trx);

      if (row?.peer !== peer.issuer) {
        return NO_TICKET;
      }

      if (row.phase !== 'offered') {
        return refuseRead(row);
      }

      await deps.tables.put(trx, 'send_tickets', { ...row, readAtMs: atMs });

      return readOfferedIndex(row);
    });

  const writeReadEnd = async (ticket: string): Promise<void> => {
    await deps.transact(async (trx, atMs) => {
      const row = await readSendTicket(deps.tables, ticket, trx);

      if (row?.phase === 'offered') {
        await deps.tables.put(trx, 'send_tickets', { ...row, readAtMs: atMs });
      }

      return null;
    });
  };

  return {
    isRead: (ticket) => counts.has(ticket),
    readIndex: admitRead,
    openBlob: async (ticket, wanted, peer, admit) => {
      const index = await admitRead(ticket, peer, admit);

      if (isRefused(index)) {
        return index;
      }

      const body = await openBlob(ticket, index, wanted);

      return body === null
        ? buildRefused('NOT_FOUND', 'the move has no such file')
        : readCounted(body, {
            count: (change) => {
              count(ticket, change);
            },

            // a long file counts as a read until its end
            onEnd: () => writeReadEnd(ticket),
          });
    },
  };
}

function refuseRead(row: SendTicket): Refused {
  return match(row.phase)
    .with('aborted', () => {
      const why = ErrorSchema.parse(JSON.parse(row.why ?? 'null'));

      return buildRefused('CONFLICT', `the source gave the move up: ${why.message}`);
    })
    .otherwise(() => buildRefused('CONFLICT', 'the source offers no files of this move now'));
}

interface ReadCounter {
  readonly count: (change: 1 | -1) => void;
  readonly onEnd: () => Promise<void>;
}

async function* readCounted(
  body: AsyncIterable<Uint8Array>,
  counter: ReadCounter,
): AsyncGenerator<Uint8Array, void, undefined> {
  counter.count(1);

  try {
    yield* body;
  } finally {
    counter.count(-1);
  }

  await counter.onEnd();
}
