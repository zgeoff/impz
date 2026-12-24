import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type * as z from 'zod';
import { buildRefused } from '../../core/build-refused';
import { isRefused } from '../../core/is-refused';
import type {
  Ask,
  Claims,
  Held,
  Holder,
  ImpCopy,
  Json,
  Refused,
  SavedFiles,
  Tables,
  Trx,
} from '../../core/types';
import { buildClaim } from './build-claim';
import type { AcceptAnswerSchema, IndexAnswerSchema, MoveIndex, Refusal } from './constants';
import { HeardAnswerSchema, JsonSchema, MoveIndexSchema, RefusalSchema } from './constants';
import type { MoveTables, MovesNeeds, SendTicket, StepResult } from './types';

interface SenderParts {
  readonly tables: Tables<MoveTables>;
  readonly claims: Claims;
  readonly buildHolder: (ticket: string) => Holder;
  readonly trigger: (ticket: string) => void;
}

// The host that an imp leaves. One commit here, in `acceptMove`, is the move.
export function createSender(needs: MovesNeeds, parts: SenderParts) {
  const imps = needs.imps;
  const files = needs.files;
  const transact = needs.transact;

  // tickets whose offer this run of impd has made
  const opened = new Set<string>();

  const readTicket = async (id: string, trx?: Trx): Promise<SendTicket | undefined> => {
    const [row] = await parts.tables.select('send_tickets', trx).where('id', '=', id).list();

    return row;
  };

  const writeTicket = (trx: Trx, row: SendTicket): Promise<void> =>
    parts.tables.put(trx, 'send_tickets', { ...row, changedAtMs: needs.now() });

  const abortMove = (id: string, why: Refusal): Promise<Refused | null> =>
    transact(async (trx) => {
      const row = await readTicket(id, trx);

      if (row === undefined || row.phase === 'aborted') {
        return null;
      }

      if (row.phase !== 'preparing' && row.phase !== 'offered') {
        return buildRefused('CONFLICT', 'the imp has moved already');
      }

      const token = parts.claims.buildToken(`leaving/${id}`);

      const freed = await imps.writeImp(trx, { id: row.impID, by: 'impd', token }, { claim: null });

      if (isRefused(freed)) {
        return freed;
      }

      await files.dropFiles(trx, parts.buildHolder(id));

      await writeTicket(trx, {
        ...row,
        phase: 'aborted',
        why: JSON.stringify({ code: why.code, message: why.message }),
      });

      return null;
    });

  // claims, exports, stops and captures the imp, in one turn
  const prepareImp = async (
    held: Held,
    id: string,
    peer: string,
  ): Promise<{ copy: ImpCopy<'move'>; disk: SavedFiles } | Refused> => {
    const state = held.imp.state;

    if (state !== 'running' && state !== 'stopped') {
      return buildRefused('CONFLICT', `${held.imp.name} is ${state}: stop it, then move it`);
    }

    const copy = await transact(async (trx) => {
      const imp = await held.claim(trx, buildClaim(parts.claims, 'leaving', id, held.imp.name));

      if (isRefused(imp)) {
        return imp;
      }

      const exported = await imps.exportImp(trx, imp, 'move');

      if (isRefused(exported)) {
        return exported;
      }

      for (const each of exported.files) {
        const kept = await files.holdFiles(trx, each, { holder: parts.buildHolder(id) });

        if (isRefused(kept)) {
          return kept;
        }
      }

      await writeTicket(trx, {
        id,
        impID: imp.id,
        peer,
        phase: 'preparing',
        moveIndex: null,
        rights: null,
        why: null,
        leftBehind: '[]',
        changedAtMs: 0,
      });

      return exported;
    });

    if (isRefused(copy)) {
      return copy;
    }

    const stopped = await held.stop({ how: 'asked' });

    if (isRefused(stopped)) {
      return stopped;
    }

    const disk = await held.capture({ kind: 'move-disk', holder: parts.buildHolder(id) });

    return isRefused(disk) ? disk : { copy, disk };
  };

  const offerImp = async (
    id: string,
    prepared: Readonly<{ copy: ImpCopy<'move'>; disk: SavedFiles }>,
  ): Promise<Refused | null> => {
    const sealed = await files.sealFiles(
      [...prepared.copy.files, prepared.disk.id],
      new AbortController().signal,
    );

    const index = {
      copy: prepared.copy.toJson(),
      files: sealed.map((each) => ({
        id: each.id,
        kind: each.kind,
        origin: each.origin,
        diskBytes: each.diskBytes,
        createdAtMs: each.createdAtMs,
        sealed: each.sealed,
      })),
    };

    const offered = await transact(async (trx) => {
      const row = await readTicket(id, trx);

      if (row?.phase !== 'preparing') {
        return buildRefused('CONFLICT', 'the move was aborted, and the imp stays here');
      }

      await writeTicket(trx, { ...row, phase: 'offered', moveIndex: JSON.stringify(index) });

      return null;
    });

    if (isRefused(offered)) {
      await transact(async (trx) => {
        await files.dropFiles(trx, parts.buildHolder(id));

        return null;
      });
    }

    return offered;
  };

  const removeImp = async (row: SendTicket): Promise<StepResult> => {
    const token = parts.claims.buildToken(`gone/${row.id}`);

    const removed = await imps.withImp({ id: row.impID, by: 'impd', token }, (held) =>
      held.remove(),
    );

    invariant(!isRefused(removed) || removed.code === 'NOT_FOUND', 'the moved imp stays');

    await transact(async (trx) => {
      await files.dropFiles(trx, parts.buildHolder(row.id));

      await writeTicket(trx, { ...row, phase: 'removed' });

      return null;
    });

    return 'wait';
  };

  const openMove = async (row: SendTicket): Promise<StepResult> => {
    if (opened.has(row.id)) {
      return 'wait';
    }

    const imp = await imps.readImp(row.impID);

    invariant(imp, 'an offered imp is gone');

    const answered = await needs.callPeer(row.peer, 'open', {
      ticket: row.id,
      impID: row.impID,
      wanted: { name: imp.name, project: imp.project, servicePorts: imp.servicePorts },
    });

    const answer = HeardAnswerSchema.parse(answered);

    if (answer.kind === 'refused') {
      await abortMove(row.id, answer);
    } else {
      opened.add(row.id);
    }

    return 'wait';
  };

  return {
    abortMove,
    readTicket,
    listTickets: () => parts.tables.select('send_tickets').list(),

    // Answers with the ticket once the imp is claimed, stopped, captured and offered
    startMove: async (ask: Ask, to: string): Promise<string | Refused> => {
      const peer = await needs.readPeerIssuer(to);

      if (peer === null) {
        return buildRefused('PRECONDITION_FAILED', `${to} is not a trusted host here`);
      }

      const imp = await imps.readImp(ask.id);

      if (imp === null) {
        return buildRefused('NOT_FOUND', `imp ${ask.id} not found`);
      }

      const answered = await needs.callPeer(peer, 'check', {
        name: imp.name,
        project: imp.project,
        servicePorts: imp.servicePorts,
      });

      const checked = HeardAnswerSchema.parse(answered);

      if (checked.kind === 'refused') {
        return buildRefused(checked.code, checked.message);
      }

      const id = needs.createID();

      const settle = async (failure: Refusal): Promise<void> => {
        const aborted = await abortMove(id, failure);

        invariant(!isRefused(aborted), 'a move that never opened could not be aborted');
      };

      try {
        const prepared = await imps.withImp(ask, (held) => prepareImp(held, id, peer));

        const failed = isRefused(prepared) ? prepared : await offerImp(id, prepared);

        if (failed !== null) {
          await settle(failed);

          return failed;
        }
      } catch (error) {
        await settle({ code: 'INTERNAL_SERVER_ERROR', message: String(error) });

        throw error;
      }

      parts.trigger(id);

      return id;
    },

    // The target asks this as often as it likes, and gets the one answer on record.
    acceptMove: async (
      id: string,
      peer: string,
    ): Promise<z.infer<typeof AcceptAnswerSchema> | Refused> => {
      const decided = await transact(async (trx) => {
        const row = await readTicket(id, trx);

        if (row?.peer !== peer) {
          return buildRefused('NOT_FOUND', `no move ${id}`);
        }

        if (row.phase !== 'offered') {
          return null;
        }

        const token = parts.claims.buildToken(`leaving/${id}`);
        const ask = { id: row.impID, by: 'impd', token } as const;

        const imp = await imps.writeImp(trx, ask, {});

        if (isRefused(imp)) {
          return imp;
        }

        const rights = await imps.exportImp(trx, imp, 'move');

        if (isRefused(rights)) {
          return rights;
        }

        const claim = buildClaim(parts.claims, 'gone', id, imp.name);

        const gone = await imps.writeImp(trx, ask, { claim });

        if (isRefused(gone)) {
          return gone;
        }

        await writeTicket(trx, { ...row, phase: 'moved', rights: JSON.stringify(rights.toJson()) });

        return null;
      });

      if (isRefused(decided)) {
        return decided;
      }

      const row = await readTicket(id);

      invariant(row, 'a ticket never goes');

      return match(row.phase)
        .with('preparing', 'offered', () => ({ kind: 'not-yet' as const }))
        .with('moved', 'removing', 'removed', () => ({
          kind: 'moved' as const,
          rights: JsonSchema.parse(JSON.parse(row.rights ?? 'null')),
        }))
        .with('aborted', () => ({
          kind: 'aborted' as const,
          why: RefusalSchema.parse(JSON.parse(row.why ?? 'null')),
        }))
        .exhaustive();
    },

    // the target has the imp, and names what stayed behind
    finishMove: async (id: string, peer: string, left: Json): Promise<Refused | null> => {
      const finished = await transact(async (trx) => {
        const row = await readTicket(id, trx);

        if (row?.peer !== peer) {
          return buildRefused('NOT_FOUND', `no move ${id}`);
        }

        if (row.phase === 'removing' || row.phase === 'removed') {
          return null;
        }

        if (row.phase !== 'moved') {
          return buildRefused('CONFLICT', 'the imp was never handed over');
        }

        await writeTicket(trx, { ...row, phase: 'removing', leftBehind: JSON.stringify(left) });

        return null;
      });

      if (!isRefused(finished)) {
        parts.trigger(id);
      }

      return finished;
    },

    readIndex: async (
      id: string,
      peer: string,
    ): Promise<z.infer<typeof IndexAnswerSchema> | Refused> => {
      const row = await readTicket(id);

      if (row?.peer !== peer || row.phase !== 'offered') {
        return buildRefused('NOT_FOUND', `no open move ${id}`);
      }

      return { kind: 'index', index: parseIndex(row) };
    },

    // the path of the file with this digest, while the move is offered to the peer
    readFilePath: async (id: string, peer: string, digest: string): Promise<string | null> => {
      const row = await readTicket(id);

      if (row?.peer !== peer || row.phase !== 'offered') {
        return null;
      }

      const found = parseIndex(row).files.find((each) => each.sealed.digest === digest);

      return found === undefined ? null : files.readPath(found.id);
    },

    runStep: (row: SendTicket): Promise<StepResult> =>
      match(row.phase)
        .with('offered', () => openMove(row))
        .with('removing', () => removeImp(row))
        .with('preparing', 'moved', 'removed', 'aborted', () => Promise.resolve('wait' as const))
        .exhaustive(),
  };
}

function parseIndex(row: SendTicket): MoveIndex {
  return MoveIndexSchema.parse(JSON.parse(row.moveIndex ?? 'null'));
}
