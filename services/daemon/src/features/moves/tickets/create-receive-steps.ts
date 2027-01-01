import { formatImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { Left } from '../../../core/definition/types';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { FilesID, ImpID, Json, Stop, Trx } from '../../../core/tables/types';
import type { TrustedIssuer } from '../trust/types';
import { LeftListSchema, WhySchema } from './constants';
import { createFilesFetch } from './create-files-fetch';
import { readReceiveTicket } from './read-receive-ticket';
import { requirePeerAnswer } from './require-peer-answer';
import type { CheckAbort, MoveIndex, ReceiveTicket, ReceiverDeps, StepResult } from './types';

const HOUR_MS = 3_600_000;

// The source gives an offer up after 24 hours, so by then nothing waits for this host.
const FETCH_LIMIT_MS = 24 * HOUR_MS + 600_000;
const DROP_LIMIT_MS = 24 * HOUR_MS;
const NO_GRANTS_KEPT = 'this host keeps no grants of imps from that host';

interface Why {
  readonly code: string;
  readonly message: string;
  readonly isHeard?: boolean | undefined;
}

type Change = Pick<ReceiveTicket, 'phase'> & Partial<Pick<ReceiveTicket, 'why' | 'leftBehind'>>;

// Takes a ticket on from its phase. Once this host has asked for the imp it drops nothing alone, and
// it says "done" only once its own commit made the imp usable.
export function createReceiveSteps(deps: ReceiverDeps) {
  const createFiles = createFilesFetch(deps);
  const imps = deps.imps;

  // the tickets that this host fetches now, each with what ends its fetch
  const fetches = new Map<string, AbortController>();

  const dropHold = (trx: Trx, row: Pick<ReceiveTicket, 'id'>): Promise<void> =>
    deps.files.dropFiles(trx, { holder: deps.buildHolder(row.id) });

  // Takes a ticket on from the phase that the caller read, unless something else did first
  const writePhase = async (row: ReceiveTicket, change: Change): Promise<void> => {
    await deps.transact(async (trx, atMs) => {
      const current = await readReceiveTicket(deps.tables, row.id, trx);

      if (current?.phase === row.phase) {
        await deps.tables.put(trx, 'receive_tickets', { ...current, ...change, changedAtMs: atMs });
      }

      return null;
    });
  };

  const writeGivenUp = async (row: ReceiveTicket, why: Why): Promise<StepResult> => {
    deps.log.warn('{imp} does not come here: {why}', {
      ticket: row.id,
      imp: formatName(row),
      why: why.message,
    });

    await writePhase(row, {
      phase: 'dropping',
      why: JSON.stringify({
        code: why.code,
        message: why.message,
        ...(why.isHeard === true && { isHeard: true }),
      }),
    });

    return 'again';
  };

  const requirePeer = async (row: ReceiveTicket): Promise<TrustedIssuer> => {
    const peer = await deps.readTrusted(row.peer);

    if (peer === null) {
      throw new Error(`this host no longer trusts ${row.peer}; trust it again to end the move`);
    }

    return peer;
  };

  // Runs the calls of a step, which end when impd stops or trust in the peer does
  const withPeer = async <T>(
    row: ReceiveTicket,
    work: (peer: TrustedIssuer, signal: Stop) => Promise<T>,
  ): Promise<T> => {
    const trust = deps.readTrustEnd(row.peer);

    try {
      const peer = await requirePeer(row);

      return await work(peer, AbortSignal.any([deps.stopping, trust.signal]));
    } finally {
      trust.end();
    }
  };

  // Drops every grant of an imp whose source isn't trusted to bring any, and says which
  const dropUnkeptGrants = async (trx: Trx, row: ReceiveTicket): Promise<Left[]> => {
    const peer = await deps.readTrusted(row.peer, trx);

    if (peer?.isGrantsKept === true) {
      return [];
    }

    const dropped = await imps.dropGrants(trx, toTagged<ImpID>(row.impID));

    return dropped.map((secret) => ({ what: `grant ${secret}`, why: NO_GRANTS_KEPT }));
  };

  const createImp = (row: ReceiveTicket, index: MoveIndex): Promise<Refused | null> => {
    const disk = index.files.at(-1);

    invariant(disk, 'an index names the disk of its imp');

    return imps.createImp({
      id: toTagged<ImpID>(row.impID),
      ticket: row.id,
      claim: deps.buildClaim(`arriving/${row.id}`, { name: row.impName, project: row.impProject }),
      copy: index.copy,
      disk: { id: toTagged<FilesID>(disk.id), bytes: disk.diskBytes },
      notes: index.start === 'sleeping' && disk.memory !== null ? disk.memory.notes : null,
      also: async (trx, left) => {
        const unkept = await dropUnkeptGrants(trx, row);
        const current = await readReceiveTicket(deps.tables, row.id, trx);

        invariant(current, 'a ticket stays while its imp is made');

        await deps.tables.put(trx, 'receive_tickets', {
          ...current,
          leftBehind: JSON.stringify([...left, ...unkept]),
        });
      },
    });
  };

  const readWholeMove = (row: ReceiveTicket, ends: Stop): Promise<Refused | null> =>
    withPeer(row, async (peer, stop) => {
      const signal = AbortSignal.any([stop, ends]);

      const answer = await deps.peers.readIndex(peer, row.id, signal);

      const index = requirePeerAnswer(answer);

      if (isRefused(index)) {
        return index;
      }

      const unreadable = imps.checkCopy(index.copy);

      if (unreadable !== null) {
        return unreadable;
      }

      const refused = await createFiles({ row, peer, signal }, index);

      return refused ?? createImp(row, index);
    });

  // Brings the whole move here, unless somebody gives it up meanwhile
  const bringMove = async (row: ReceiveTicket): Promise<Refused | 'given up' | null> => {
    const fetching = new AbortController();

    fetches.set(row.id, fetching);

    try {
      return await readWholeMove(row, fetching.signal);
    } catch (error) {
      if (fetching.signal.aborted) {
        return 'given up';
      }

      throw error;
    } finally {
      fetches.delete(row.id);
    }
  };

  // This host drops nothing alone once it asks. Without trust in the source it could never ask, so
  // the ticket then stays as it is, and the next step gives the imp up.
  const writeAsking = async (row: ReceiveTicket): Promise<void> => {
    await deps.transact(async (trx, atMs) => {
      const current = await readReceiveTicket(deps.tables, row.id, trx);
      const peer = await deps.readTrusted(row.peer, trx);

      if (current?.phase === 'fetching' && peer !== null) {
        await deps.tables.put(trx, 'receive_tickets', {
          ...current,
          phase: 'asking',
          changedAtMs: atMs,
        });
      }

      return null;
    });
  };

  const bringImp = async (row: ReceiveTicket): Promise<StepResult> => {
    if (deps.nowMs() - row.createdAtMs > FETCH_LIMIT_MS) {
      return writeGivenUp(row, {
        code: 'TIMEOUT',
        message: `${formatName(row)} did not arrive within a day`,
      });
    }

    if ((await deps.readTrusted(row.peer)) === null) {
      return writeGivenUp(row, {
        code: 'UNTRUSTED_HOST',
        message: 'the target no longer trusts the source of this move',
      });
    }

    const refused = await bringMove(row);

    if (refused === 'given up') {
      return 'again';
    }

    if (refused !== null) {
      return writeGivenUp(row, refused);
    }

    await writeAsking(row);

    return 'again';
  };

  // Ends the claim in the commit that ends the wait, and takes away what the imp lost on the way
  const activateImp = async (row: ReceiveTicket, rights: Json): Promise<void> => {
    const activated = await deps.transact(async (trx, atMs) => {
      const current = await readReceiveTicket(deps.tables, row.id, trx);

      if (current?.phase !== 'asking') {
        return null;
      }

      const imp = await imps.writeImp(
        trx,
        {
          id: toTagged<ImpID>(row.impID),
          by: 'impd',
          token: deps.buildToken(`arriving/${row.id}`),
        },
        { claim: null, lastActiveAtMs: atMs },
      );

      if (isRefused(imp)) {
        return imp;
      }

      const refused = await imps.narrowImp(trx, imp, rights);

      if (refused !== null) {
        return refused;
      }

      const unkept = await dropUnkeptGrants(trx, row);

      await dropHold(trx, row);

      await deps.tables.put(trx, 'receive_tickets', {
        ...current,
        phase: 'here',
        leftBehind: JSON.stringify([...readLeft(current), ...unkept]),
        changedAtMs: atMs,
      });

      return null;
    });

    if (isRefused(activated)) {
      throw new Error(
        `${formatName(row)} arrived and can't be used yet: ${activated.message} It stays hidden here, and the source keeps its copy.`,
      );
    }

    deps.log.info('{imp} moved here', { ticket: row.id, imp: formatName(row) });
  };

  const sendAccept = async (row: ReceiveTicket): Promise<StepResult> => {
    const answer = await withPeer(row, (peer, signal) =>
      deps.peers.callPeer(peer, 'accept', { ticket: row.id }, signal),
    );

    if (isRefused(answer)) {
      throw new Error(`the source did not hand ${formatName(row)} over: ${answer.message}`);
    }

    return match(answer)
      .returnType<Promise<StepResult>>()
      .with({ kind: 'aborted' }, (aborted) => writeGivenUp(row, { ...aborted.why, isHeard: true }))
      .with({ kind: 'moved' }, async (moved) => {
        await activateImp(row, moved.rights);

        return 'again';
      })
      .with({ kind: 'not-yet' }, () => {
        throw new Error('the source has not decided yet');
      })
      .exhaustive();
  };

  // The grants apply here and not beside the commit, because a restart may come between the two.
  const sendDone = async (row: ReceiveTicket): Promise<StepResult> => {
    await imps.applyGrants();

    const answer = await withPeer(row, (peer, signal) =>
      deps.peers.callPeer(peer, 'done', { ticket: row.id, left: readLeft(row) }, signal),
    );

    if (isRefused(answer)) {
      throw new Error(`the source did not hear that ${formatName(row)} is here: ${answer.message}`);
    }

    await writePhase(row, { phase: 'done' });

    return 'rest';
  };

  const sendDrop = async (row: ReceiveTicket, why: Why): Promise<void> => {
    const isLate = deps.nowMs() - row.changedAtMs > DROP_LIMIT_MS;

    if (why.isHeard === true || isLate) {
      return;
    }

    const ask = { ticket: row.id, why: { code: why.code, message: why.message } };

    const answer = await withPeer(row, (peer, signal) =>
      deps.peers.callPeer(peer, 'drop', ask, signal),
    );

    if (isRefused(answer)) {
      throw new Error(`the source did not hear that ${formatName(row)} stays: ${answer.message}`);
    }
  };

  const dropImp = async (row: ReceiveTicket): Promise<StepResult> => {
    const refused = await imps.removeImp(
      toTagged<ImpID>(row.impID),
      deps.buildToken(`arriving/${row.id}`),
    );

    if (refused !== null) {
      throw new Error(`${formatName(row)} is still here: ${refused.message}`);
    }

    await imps.removeCutMemory(row.id);

    await deps.transact(async (trx) => {
      await dropHold(trx, row);

      return null;
    });

    await sendDrop(row, WhySchema.parse(JSON.parse(row.why ?? 'null')));
    await writePhase(row, { phase: 'dropped' });

    return 'rest';
  };

  return {
    // Gives up a move that still fetches. `check` decides in the transaction that does it.
    abortMove: async (ticket: string, check: CheckAbort): Promise<Refused | null> => {
      const refused = await deps.transact(async (trx, atMs) => {
        const row = await readReceiveTicket(deps.tables, ticket, trx);

        invariant(row, `the ticket ${ticket} was read before`);

        const denied = await check(trx);

        if (denied !== null || row.phase === 'dropping' || row.phase === 'dropped') {
          return denied;
        }

        if (row.phase !== 'fetching') {
          return buildRefused(
            'CONFLICT',
            `${formatName(row)} may be this host's already, so this move can't be given up here`,
          );
        }

        await deps.tables.put(trx, 'receive_tickets', {
          ...row,
          phase: 'dropping',
          why: JSON.stringify({ code: 'ABORTED', message: 'somebody gave the move up' }),
          changedAtMs: atMs,
        });

        return null;
      });

      if (refused === null) {
        fetches.get(ticket)?.abort();
        deps.trigger(ticket);
      }

      return refused;
    },

    runStep: async (id: string): Promise<StepResult> => {
      const row = await readReceiveTicket(deps.tables, id);

      if (row === null) {
        return 'rest';
      }

      return match(row.phase)
        .returnType<Promise<StepResult>>()
        .with('fetching', () => bringImp(row))
        .with('asking', () => sendAccept(row))
        .with('here', () => sendDone(row))
        .with('dropping', () => dropImp(row))
        .with('done', 'dropped', () => Promise.resolve('rest'))
        .exhaustive();
    },
  };
}

function formatName(row: ReceiveTicket): string {
  return formatImpRef({ name: row.impName, project: row.impProject });
}

function readLeft(row: ReceiveTicket): readonly Left[] {
  return LeftListSchema.parse(JSON.parse(row.leftBehind));
}
