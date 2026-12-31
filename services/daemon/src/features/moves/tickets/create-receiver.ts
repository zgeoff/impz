import { toTagged } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { ImpID, Trx } from '../../../core/tables/types';
import type { TrustedIssuer } from '../trust/types';
import { OpenedSchema } from './constants';
import { createReceiveSteps } from './create-receive-steps';
import { readReceiveTicket } from './read-receive-ticket';
import type { PeerAnswer, PeerAsk, ReceiverDeps } from './types';

const FETCHING_PER_PEER = 8;
const FETCHING_IN_ALL = 32;

// checks and stores a signed call inside the transaction of the write that it asks for
export type AdmitCall = (trx: Trx, atMs: number) => Promise<Refused | null>;

// The host that an imp comes to: the calls that it answers, and the steps of the tickets it took
export function createReceiver(deps: ReceiverDeps) {
  const steps = createReceiveSteps(deps);
  const imps = deps.imps;

  const checkMove = async (ask: PeerAsk<'check'>, peer: TrustedIssuer): Promise<Refused | null> => {
    if (!deps.takesMoves) {
      return buildRefused('PRECONDITION_FAILED', 'the target takes no imps: IMP_MOVE_SETS is off');
    }

    if (peer.url === null) {
      return buildRefused(
        'PEER_UNREACHABLE',
        'the target has no URL for this host: trust this host there again, with its URL',
      );
    }

    const clash = await imps.checkName(ask.wanted);

    if (clash !== null) {
      return clash;
    }

    const room = await deps.files.withRoom(ask.bytes, () => Promise.resolve(null));

    return isRefused(room) ? room : null;
  };

  const checkOpen = async (ask: PeerAsk<'open'>, peer: TrustedIssuer): Promise<Refused | null> => {
    const known = await readReceiveTicket(deps.tables, ask.ticket);

    if (known !== null) {
      return null;
    }

    const present = await imps.readImp(toTagged<ImpID>(ask.impID));

    return present === null
      ? checkMove(ask, peer)
      : buildRefused('CONFLICT', `the target already has ${present.name}, with the same ID`);
  };

  const checkFetching = async (trx: Trx, peer: string): Promise<Refused | null> => {
    const fetching = await deps.tables
      .select(trx)
      .from('receive_tickets')
      .where('phase', '=', 'fetching')
      .list();

    const own = fetching.filter((row) => row.peer === peer);

    return own.length >= FETCHING_PER_PEER || fetching.length >= FETCHING_IN_ALL
      ? buildRefused('TOO_MANY_MOVES', 'the target takes too many imps already; try again later')
      : null;
  };

  return {
    listOpen: async (): Promise<readonly string[]> => {
      const rows = await deps.tables
        .select()
        .from('receive_tickets')
        .whereIn('phase', ['fetching', 'asking', 'here', 'dropping'])
        .orderBy('createdAtMs', 'asc')
        .list();

      return rows.map((row) => row.id);
    },

    // Whether this host could take the imp now. It stores nothing but the call's nonce.
    checkMove: async (
      ask: PeerAsk<'check'>,
      peer: TrustedIssuer,
      admit: AdmitCall,
    ): Promise<PeerAnswer<'check'> | Refused> => {
      const denied = await deps.transact(admit);

      if (denied !== null) {
        return denied;
      }

      const refused = await checkMove(ask, peer);

      return refused ?? { facts: imps.readHostFacts(), form: deps.files.streams?.form ?? null };
    },

    // The commit is the ticket. The same call again finds it, and answers the same.
    openMove: async (
      ask: PeerAsk<'open'>,
      peer: TrustedIssuer,
      admit: AdmitCall,
    ): Promise<PeerAnswer<'open'> | Refused> => {
      const refused = await checkOpen(ask, peer);

      const opened = await deps.transact(async (trx, atMs) => {
        const denied = await admit(trx, atMs);

        if (denied !== null) {
          return denied;
        }

        const taken = await readReceiveTicket(deps.tables, ask.ticket, trx);

        if (taken !== null) {
          return taken.peer === peer.issuer && taken.impID === ask.impID
            ? null
            : buildRefused('CONFLICT', 'another move has this ticket');
        }

        if (refused !== null) {
          return refused;
        }

        const crowded = await checkFetching(trx, peer.issuer);

        if (crowded !== null) {
          return crowded;
        }

        await deps.tables.insert(trx, 'receive_tickets', {
          id: ask.ticket,
          impID: toTagged<ImpID>(ask.impID),
          impName: ask.wanted.name,
          impProject: ask.wanted.project,
          peer: peer.issuer,
          phase: 'fetching',
          opened: JSON.stringify(OpenedSchema.parse({ bytes: ask.bytes })),
          why: null,
          leftBehind: '[]',
          createdAtMs: atMs,
          changedAtMs: atMs,
        });

        return null;
      });

      if (isRefused(opened)) {
        return opened;
      }

      deps.trigger(ask.ticket);

      return { kind: 'heard' };
    },
    runStep: steps.runStep,
  };
}

export type Receiver = ReturnType<typeof createReceiver>;
