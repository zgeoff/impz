import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { ImpID, Trx } from '../../../core/tables/types';
import type { TrustedIssuer } from '../trust/types';
import { LeftListSchema, NO_TICKET, WhySchema } from './constants';
import type { AdmitCall } from './create-receiver';
import type { AbortOffer } from './make-abort-offer';
import { readOfferedIndex } from './read-offered-index';
import { readSendTicket } from './read-send-ticket';
import type { PeerAnswer, PeerAsk, SendTicket, SenderDeps, StepResult } from './types';

const MINUTE_MS = 60_000;

// An offer whose files nobody has read for this long is given up. A read that is under way counts
// for as long as it takes.
const UNREAD_LIMIT_MS = 30 * MINUTE_MS;
const OFFER_LIMIT_MS = 24 * 60 * MINUTE_MS;

interface SendStepsDeps extends Pick<
  SenderDeps,
  | 'tables'
  | 'transact'
  | 'readTrusted'
  | 'readTrustEnd'
  | 'departures'
  | 'files'
  | 'peers'
  | 'buildClaim'
  | 'buildToken'
  | 'buildHolder'
  | 'nowMs'
  | 'stopping'
  | 'trigger'
  | 'log'
> {
  readonly abortOffer: AbortOffer;

  // whether the target reads a file of the ticket now
  readonly isRead: (ticket: string) => boolean;
}

// The source's half of a move once its files are offered: the answers to the target, and the steps
// that the loop takes. The commit of `accept` is the move.
export function createSendSteps(deps: SendStepsDeps) {
  // the tickets whose target has said that it heard of them
  const heard = new Set<string>();

  // a ticket of another host is no ticket to the caller
  const readOwn = async (
    trx: Trx,
    ticket: string,
    peer: TrustedIssuer,
  ): Promise<SendTicket | null> => {
    const row = await readSendTicket(deps.tables, ticket, trx);

    return row?.peer === peer.issuer ? row : null;
  };

  const handOver = async (
    trx: Trx,
    row: SendTicket,
    atMs: number,
  ): Promise<PeerAnswer<'accept'> | Refused> => {
    const id = toTagged<ImpID>(row.impID);
    const imp = { name: row.impName, project: row.impProject };

    // a grant that went since the first export is left out here
    const rights = await deps.departures.exportImp(trx, id, readLeft(row));

    if (isRefused(rights)) {
      return rights;
    }

    const handed = await deps.departures.writeImp(
      trx,
      { id, by: 'impd', token: deps.buildToken(`leaving/${row.id}`) },
      { claim: deps.buildClaim(`gone/${row.id}`, imp) },
    );

    if (isRefused(handed)) {
      return handed;
    }

    const json = rights.toJson();

    await deps.tables.put(trx, 'send_tickets', {
      ...row,
      phase: 'moved',
      rights: JSON.stringify(json),
      changedAtMs: atMs,
    });

    return { kind: 'moved', rights: json };
  };

  const answerAccept = (
    trx: Trx,
    row: SendTicket,
    atMs: number,
  ): Promise<PeerAnswer<'accept'> | Refused> =>
    match(row.phase)
      .returnType<Promise<PeerAnswer<'accept'> | Refused>>()
      .with('preparing', () => Promise.resolve({ kind: 'not-yet' }))
      .with('offered', () => handOver(trx, row, atMs))
      .with('moved', 'removing', 'removed', () => Promise.resolve(readRights(row)))
      .with('aborted', () => Promise.resolve({ kind: 'aborted', why: readWhy(row) }))
      .exhaustive();

  const freeName = async (ticket: string): Promise<void> => {
    const row = await readSendTicket(deps.tables, ticket);

    // once the target says that the imp is there, the name may be another imp's here
    if (row?.phase !== 'moved') {
      return;
    }

    try {
      await deps.departures.beforeHandover(toTagged<ImpID>(row.impID));
    } catch (error) {
      deps.log.warn('{imp} moves, and its names stay here for now: {error}', {
        ticket,
        imp: formatName(row),
        error: getErrorMessage(error),
      });
    }
  };

  const isExpired = (row: SendTicket, nowMs: number): boolean => {
    const isUnread = nowMs - (row.readAtMs ?? row.changedAtMs) > UNREAD_LIMIT_MS;

    return nowMs - row.createdAtMs > OFFER_LIMIT_MS || (isUnread && !deps.isRead(row.id));
  };

  // `isDue` decides on the ticket as it is in the write
  const writeAbort = async (
    ticket: string,
    why: Pick<Refused, 'code' | 'message'>,
    isDue: (row: SendTicket, atMs: number) => boolean = () => true,
  ) => {
    const aborted = await deps.transact(async (trx, atMs) => {
      const row = await readSendTicket(deps.tables, ticket, trx);

      return row?.phase === 'offered' && isDue(row, atMs)
        ? deps.abortOffer(trx, row, why, atMs)
        : null;
    });

    if (isRefused(aborted)) {
      throw new Error(`the move ${ticket} did not end: ${aborted.message}`);
    }
  };

  const callOpen = async (row: SendTicket): Promise<Refused | null> => {
    const trust = deps.readTrustEnd(row.peer);

    try {
      const peer = await deps.readTrusted(row.peer);

      // without trust nobody can read the offer, so it runs out
      if (peer === null) {
        return null;
      }

      const ask = readAsk(row, deps.departures.parseWanted);

      const answer = await deps.peers.callPeer(
        peer,
        'open',
        { ...ask, ticket: row.id, impID: row.impID },
        AbortSignal.any([deps.stopping, trust.signal]),
      );

      if (isRefused(answer)) {
        return answer;
      }

      heard.add(row.id);

      return null;
    } finally {
      trust.end();
    }
  };

  const runOffer = async (row: SendTicket): Promise<StepResult> => {
    if (isExpired(row, deps.nowMs())) {
      const why = {
        code: 'TIMEOUT',
        message: `the target did not take ${formatName(row)} in time, so it stays on this host`,
      };

      await writeAbort(row.id, why, isExpired);

      return 'rest';
    }

    if (row.readAtMs !== null || heard.has(row.id)) {
      return 'rest';
    }

    const refused = await callOpen(row);

    if (refused !== null) {
      await writeAbort(row.id, refused);
    }

    return 'rest';
  };

  // The target has the imp and says so, which is the only thing that removes it here.
  const removeImp = async (row: SendTicket): Promise<StepResult> => {
    const refused = await deps.departures.removeImp(
      toTagged<ImpID>(row.impID),
      deps.buildToken(`gone/${row.id}`),
    );

    if (refused !== null) {
      throw new Error(`${formatName(row)} is still here: ${refused.message}`);
    }

    await deps.transact(async (trx, atMs) => {
      const current = await readSendTicket(deps.tables, row.id, trx);

      if (current?.phase === 'removing') {
        await deps.files.dropFiles(trx, { holder: deps.buildHolder(row.id) });

        await deps.tables.put(trx, 'send_tickets', {
          ...current,
          phase: 'removed',
          moveIndex: null,
          changedAtMs: atMs,
        });
      }

      return null;
    });

    deps.log.info('{imp} moved away', { ticket: row.id, imp: formatName(row) });

    return 'rest';
  };

  return {
    acceptMove: async (
      ask: PeerAsk<'accept'>,
      peer: TrustedIssuer,
      admit: AdmitCall,
    ): Promise<PeerAnswer<'accept'> | Refused> => {
      const answer = await deps.transact(async (trx, atMs) => {
        const denied = await admit(trx, atMs);

        if (denied !== null) {
          return denied;
        }

        const row = await readOwn(trx, ask.ticket, peer);

        return row === null ? NO_TICKET : answerAccept(trx, row, atMs);
      });

      if (!isRefused(answer) && answer.kind === 'moved') {
        await freeName(ask.ticket);
      }

      return answer;
    },

    endMove: async (
      ask: PeerAsk<'done'>,
      peer: TrustedIssuer,
      admit: AdmitCall,
    ): Promise<PeerAnswer<'done'> | Refused> => {
      const answer = await deps.transact<PeerAnswer<'done'>>(async (trx, atMs) => {
        const denied = await admit(trx, atMs);

        if (denied !== null) {
          return denied;
        }

        const row = await readOwn(trx, ask.ticket, peer);

        if (row === null) {
          return NO_TICKET;
        }

        return match(row.phase)
          .returnType<Promise<PeerAnswer<'done'> | Refused>>()
          .with('moved', async () => {
            await deps.tables.put(trx, 'send_tickets', {
              ...row,
              phase: 'removing',
              leftBehind: JSON.stringify(ask.left),
              changedAtMs: atMs,
            });

            return { kind: 'heard' };
          })
          .with('removing', 'removed', () => Promise.resolve({ kind: 'heard' }))
          .with('preparing', 'offered', 'aborted', () =>
            Promise.resolve(
              buildRefused('CONFLICT', `${formatName(row)} was not handed over by this move`),
            ),
          )
          .exhaustive();
      });

      deps.trigger(ask.ticket);

      return answer;
    },

    dropMove: (
      ask: PeerAsk<'drop'>,
      peer: TrustedIssuer,
      admit: AdmitCall,
    ): Promise<PeerAnswer<'drop'> | Refused> =>
      deps.transact<PeerAnswer<'drop'>>(async (trx, atMs) => {
        const denied = await admit(trx, atMs);

        if (denied !== null) {
          return denied;
        }

        const row = await readOwn(trx, ask.ticket, peer);

        if (row === null) {
          return NO_TICKET;
        }

        return match(row.phase)
          .returnType<Promise<PeerAnswer<'drop'> | Refused>>()
          .with('preparing', 'offered', async () => {
            const refused = await deps.abortOffer(trx, row, ask.why, atMs);

            return refused ?? { kind: 'heard' };
          })
          .with('aborted', () => Promise.resolve({ kind: 'heard' }))
          .with('moved', 'removing', 'removed', () =>
            Promise.resolve(
              buildRefused('CONFLICT', `this host has handed ${formatName(row)} over already`),
            ),
          )
          .exhaustive();
      }),

    listOpen: async (): Promise<readonly string[]> => {
      const rows = await deps.tables
        .select()
        .from('send_tickets')
        .whereIn('phase', ['offered', 'removing'])
        .orderBy('createdAtMs', 'asc')
        .list();

      return rows.map((row) => row.id);
    },

    // Takes the ticket on from its phase. A move in `preparing` belongs to the call that began it.
    runStep: (row: SendTicket): Promise<StepResult> =>
      match(row.phase)
        .returnType<Promise<StepResult>>()
        .with('offered', () => runOffer(row))
        .with('removing', () => removeImp(row))
        .with('preparing', 'moved', 'removed', 'aborted', () => Promise.resolve('rest'))
        .exhaustive(),
  };
}

export type SendSteps = ReturnType<typeof createSendSteps>;

function readLeft(row: SendTicket) {
  return LeftListSchema.parse(JSON.parse(row.leftBehind));
}

function readRights(row: SendTicket): PeerAnswer<'accept'> {
  invariant(row.rights !== null, `the ticket ${row.id} of a handed-over imp keeps its rights`);

  return { kind: 'moved', rights: z.json().parse(JSON.parse(row.rights)) };
}

function readWhy(row: SendTicket): Pick<Refused, 'code' | 'message'> {
  const why = WhySchema.parse(JSON.parse(row.why ?? 'null'));

  return { code: why.code, message: why.message };
}

function formatName(row: SendTicket): string {
  return formatImpRef({ name: row.impName, project: row.impProject });
}

// The offer says what the target needs to know, so each call of `open` says the same.
function readAsk(
  row: SendTicket,
  parseWanted: SendStepsDeps['departures']['parseWanted'],
): PeerAsk<'check'> {
  const index = readOfferedIndex(row);
  const wanted = parseWanted(index.copy);

  if (isRefused(wanted)) {
    throw new Error(`this host can't read its own copy of ${formatName(row)}: ${wanted.message}`);
  }

  const blobs = [...index.files.flatMap((files) => files.blobs), index.systemDrive];

  return { wanted, bytes: blobs.reduce((total, blob) => total + (blob?.bytes ?? 0), 0) };
}
