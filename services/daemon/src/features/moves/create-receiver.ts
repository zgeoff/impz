import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type * as z from 'zod';
import { buildRefused } from '../../core/build-refused';
import { isRefused } from '../../core/is-refused';
import type { Claims, Holder, ImpID, Left, Refused, Tables, Trx } from '../../core/types';
import { buildClaim } from './build-claim';
import { AcceptAnswerSchema, HeardAnswerSchema, IndexAnswerSchema, LeftSchema } from './constants';
import type { MoveIndex, OpenAskSchema, Refusal, WantedSchema } from './constants';
import type { MoveTables, MovesNeeds, ReceiveTicket, StepResult } from './types';

interface ReceiverParts {
  readonly tables: Tables<MoveTables>;
  readonly claims: Claims;
  readonly buildHolder: (ticket: string) => Holder;
  readonly trigger: (ticket: string) => void;
}

export type Receiver = ReturnType<typeof createReceiver>;

// The host that an imp comes to. Once it has asked for the imp it drops nothing alone.
export function createReceiver(needs: MovesNeeds, parts: ReceiverParts) {
  const imps = needs.imps;
  const files = needs.files;
  const transact = needs.transact;

  const readTicket = async (id: string, trx?: Trx): Promise<ReceiveTicket | undefined> => {
    const [row] = await parts.tables.select('receive_tickets', trx).where('id', '=', id).list();

    return row;
  };

  const writeTicket = (trx: Trx, row: ReceiveTicket): Promise<void> =>
    parts.tables.put(trx, 'receive_tickets', { ...row, changedAtMs: needs.now() });

  // Moves a ticket on from the phase that the caller read, unless something else did first
  const writePhase = (
    row: ReceiveTicket,
    change: Pick<ReceiveTicket, 'phase'> & Partial<Pick<ReceiveTicket, 'why' | 'leftBehind'>>,
  ): Promise<null | Refused> =>
    transact(async (trx) => {
      const current = await readTicket(row.id, trx);

      if (current?.phase === row.phase) {
        await writeTicket(trx, { ...current, ...change });
      }

      return null;
    });

  const giveUp = async (row: ReceiveTicket, why: Refusal): Promise<StepResult> => {
    await writePhase(row, {
      phase: 'dropping',
      why: JSON.stringify({ code: why.code, message: why.message }),
    });

    return 'again';
  };

  const checkRoomFor = async (wanted: z.infer<typeof WantedSchema>): Promise<Refused | null> => {
    const clash = await imps.readNameClash(wanted);

    return clash ?? needs.checkRoom();
  };

  const createImp = (row: ReceiveTicket, index: MoveIndex) =>
    imps.createImp({
      retry: { caller: 'moves', key: row.id, request: { ticket: row.id } },
      resolve: () => {
        const copy = imps.parseCopy('move', index.copy);
        const disk = index.files.at(-1);

        invariant(disk, 'an index names the disk');

        if (isRefused(copy)) {
          return Promise.resolve(copy);
        }

        return Promise.resolve({
          copy,
          id: row.impID,
          claim: buildClaim(parts.claims, 'arriving', row.id, copy.definition.name),
          files: disk.id,
        });
      },
    });

  const bringImp = async (row: ReceiveTicket): Promise<StepResult> => {
    const answered = await needs.callPeer(row.peer, 'index', { ticket: row.id });

    const answer = IndexAnswerSchema.parse(answered);

    if (answer.kind === 'refused') {
      return giveUp(row, answer);
    }

    for (const each of answer.index.files) {
      const fetched = await files.createFiles(
        {
          ...each,
          origin: each.origin === null ? null : toTagged<ImpID>(each.origin),
          holder: parts.buildHolder(row.id),
        },
        async (path) => {
          const body = await needs.readPeer(row.peer, {
            ticket: row.id,
            digest: each.sealed.digest,
          });

          await Bun.write(path, new Response(body));
        },
      );

      if (isRefused(fetched)) {
        return giveUp(row, fetched);
      }
    }

    const created = await createImp(row, answer.index);

    if (isRefused(created)) {
      return giveUp(row, created);
    }

    await writePhase(row, { phase: 'asking', leftBehind: JSON.stringify(created.left) });

    return 'again';
  };

  // ends the claim in the commit that ends the wait
  const activateImp = async (row: ReceiveTicket, rights: z.core.util.JSONType) => {
    const activated = await transact(async (trx) => {
      const left = imps.parseCopy('move', rights);

      if (isRefused(left)) {
        return left;
      }

      const token = parts.claims.buildToken(`arriving/${row.id}`);

      const imp = await imps.writeImp(trx, { id: row.impID, by: 'impd', token }, { claim: null });

      if (isRefused(imp)) {
        return imp;
      }

      await files.dropFiles(trx, parts.buildHolder(row.id));

      await writeTicket(trx, { ...row, phase: 'here' });

      return null;
    });

    if (isRefused(activated)) {
      throw new Error(`the imp that arrived can't be used yet: ${activated.message}`);
    }
  };

  const askForImp = async (row: ReceiveTicket): Promise<StepResult> => {
    const answered = await needs.callPeer(row.peer, 'accept', { ticket: row.id });

    const answer = AcceptAnswerSchema.parse(answered);

    if (answer.kind === 'aborted') {
      return giveUp(row, answer.why);
    }

    if (answer.kind !== 'moved') {
      throw new Error('the source has not decided');
    }

    await activateImp(row, answer.rights);

    return 'again';
  };

  const sayDone = async (row: ReceiveTicket): Promise<StepResult> => {
    const left: Left[] = LeftSchema.parse(JSON.parse(row.leftBehind));

    const answered = await needs.callPeer(row.peer, 'done', {
      ticket: row.id,
      left: left.map((each) => ({ what: each.what, why: each.why })),
    });

    const answer = HeardAnswerSchema.parse(answered);

    if (answer.kind === 'refused') {
      throw new Error(`the source refused "done": ${answer.message}`);
    }

    await writePhase(row, { phase: 'done' });

    return 'wait';
  };

  const dropImp = async (row: ReceiveTicket): Promise<StepResult> => {
    const token = parts.claims.buildToken(`arriving/${row.id}`);

    const removed = await imps.withImp({ id: row.impID, by: 'impd', token }, (held) =>
      held.remove(),
    );

    if (isRefused(removed) && removed.code !== 'NOT_FOUND') {
      throw new Error(`the imp of a move that ended stays: ${removed.message}`);
    }

    await transact(async (trx) => {
      await files.dropFiles(trx, parts.buildHolder(row.id));

      return null;
    });

    // any answer that the source signed means that it heard
    await needs.callPeer(row.peer, 'drop', {
      ticket: row.id,
      why: JSON.parse(row.why ?? 'null'),
    });

    await writePhase(row, { phase: 'dropped' });

    return 'wait';
  };

  return {
    readTicket,
    listTickets: () => parts.tables.select('receive_tickets').list(),
    checkRoomFor,

    // The same ticket again answers the same.
    openMove: async (ask: z.infer<typeof OpenAskSchema>, peer: string): Promise<Refused | null> => {
      const before = await readTicket(ask.ticket);

      if (before !== undefined) {
        return before.peer === peer ? null : buildRefused('CONFLICT', 'this ticket is taken');
      }

      const id = toTagged<ImpID>(ask.impID);

      const present = await imps.readImp(id);

      const refused =
        present === null
          ? await checkRoomFor(ask.wanted)
          : buildRefused('CONFLICT', `${present.name} is here already`);

      if (refused !== null) {
        return refused;
      }

      await transact(async (trx) => {
        const taken = await readTicket(ask.ticket, trx);

        if (taken === undefined) {
          await writeTicket(trx, {
            id: ask.ticket,
            impID: id,
            peer,
            phase: 'fetching',
            why: null,
            leftBehind: '[]',
            changedAtMs: 0,
          });
        }

        return null;
      });

      parts.trigger(ask.ticket);

      return null;
    },

    abortMove: async (row: ReceiveTicket, why: Refusal): Promise<Refused | null> => {
      if (row.phase === 'dropping' || row.phase === 'dropped') {
        return null;
      }

      if (row.phase === 'fetching') {
        await writePhase(row, { phase: 'dropping', why: JSON.stringify(why) });
      }

      const current = await readTicket(row.id);

      if (current?.phase !== 'dropping') {
        return buildRefused('CONFLICT', 'this host has asked for the imp, so the source decides');
      }

      parts.trigger(row.id);

      return null;
    },

    runStep: (row: ReceiveTicket): Promise<StepResult> =>
      match(row.phase)
        .with('fetching', () => bringImp(row))
        .with('asking', () => askForImp(row))
        .with('here', () => sayDone(row))
        .with('dropping', () => dropImp(row))
        .with('done', 'dropped', () => Promise.resolve('wait' as const))
        .exhaustive(),
  };
}
