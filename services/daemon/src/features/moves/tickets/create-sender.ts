import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Left } from '../../../core/definition/types';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { FilesID, HostFacts, Trx } from '../../../core/tables/types';
import type { Check } from '../../../core/write-imp/ask';
import type { Imp } from '../../../core/write-imp/imp';
import type { TrustedIssuer } from '../trust/types';
import { ErrorSchema } from './constants';
import type { OfferFiles } from './create-offer-files';
import { createSendSteps } from './create-send-steps';
import { makeAbortOffer } from './make-abort-offer';
import { readSendTicket } from './read-send-ticket';
import type { CheckAbort, DepartingImp, ExportedImp, SenderDeps } from './types';

const MOVABLE: ReadonlySet<Imp['state']> = new Set(['running', 'sleeping', 'stopped']);

export interface SendAsk {
  readonly imp: Pick<Imp, 'id' | 'name' | 'project'>;
  readonly by: Check;

  // who asked, as the ticket keeps it, and null for a caller that owns nothing
  readonly sentBy: string | null;
  readonly to: TrustedIssuer;

  // stops the imp even with its leases, so it arrives stopped
  readonly isStopped: boolean;
}

interface ClaimPlan {
  readonly ticket: string;
  readonly hasMemory: boolean;
  readonly left: readonly Left[];
  readonly atMs: number;
}

interface Claimed {
  readonly ticket: string;
  readonly copy: ExportedImp;
  readonly hasMemory: boolean;
}

interface SenderParts extends SenderDeps {
  readonly newID: () => string;
  readonly offerFiles: Pick<OfferFiles, 'readIndex'>;

  // whether the target reads a file of the ticket now
  readonly isRead: (ticket: string) => boolean;

  // starts work that nobody waits for
  readonly runSoon: (label: string, work: () => Promise<void>) => void;
}

// The host that an imp leaves
export function createSender(deps: SenderParts) {
  const abortOffer = makeAbortOffer(deps);
  const steps = createSendSteps({ ...deps, abortOffer });
  const departures = deps.departures;

  const checkTarget = async (ask: SendAsk): Promise<HostFacts | Refused> => {
    const wanted = await departures.readDeparture(ask.imp.id);

    if (isRefused(wanted)) {
      return wanted;
    }

    const checked = await deps.peers.callPeer(ask.to, 'check', wanted, deps.stopping);

    if (isRefused(checked)) {
      return checked;
    }

    const arch = checked.facts['arch'];

    return arch === departures.arch
      ? checked.facts
      : buildRefused(
          'PRECONDITION_FAILED',
          `${ask.to.name} runs ${JSON.stringify(arch)} guests, and this host "${departures.arch}"`,
        );
  };

  const claimImp = async (
    trx: Trx,
    held: DepartingImp,
    ask: SendAsk,
    move: ClaimPlan,
  ): Promise<Claimed | Refused> => {
    const atMs = move.atMs;
    const holder = deps.buildHolder(move.ticket);

    // the claim comes first, so nothing joins the imp after its copy is written
    const imp = await held.claim(trx, deps.buildClaim(`leaving/${move.ticket}`, ask.imp));

    if (isRefused(imp)) {
      return imp;
    }

    const copy = await departures.exportImp(trx, ask.imp.id, move.left);

    if (isRefused(copy)) {
      return copy;
    }

    // a checkpoint that somebody removes meanwhile keeps its files until the ticket ends
    for (const id of copy.files) {
      const refused = await deps.files.holdFiles(trx, id, { holder });

      if (refused !== null) {
        return refused;
      }
    }

    const missing = move.hasMemory ? await held.holdMemory(trx, holder) : null;

    if (missing !== null) {
      return missing;
    }

    await deps.tables.insert(trx, 'send_tickets', {
      id: move.ticket,
      impID: ask.imp.id,
      impName: ask.imp.name,
      impProject: ask.imp.project,
      peer: ask.to.issuer,
      sentBy: ask.sentBy,
      phase: 'preparing',
      moveIndex: null,
      rights: null,
      why: null,
      leftBehind: JSON.stringify(move.left),
      createdAtMs: atMs,
      changedAtMs: atMs,
      readAtMs: null,
    });

    await departures.appendEvent(trx, ask.imp.id, 'MoveStarted');

    return { ticket: move.ticket, copy, hasMemory: move.hasMemory };
  };

  // Stops the imp where it has to stop, and copies its disk
  const captureImp = async (
    held: DepartingImp,
    ask: SendAsk,
    ticket: string,
  ): Promise<Refused | null> => {
    const how = ask.isStopped ? 'forced' : 'asked';

    if (held.state === 'running' || (held.state === 'sleeping' && ask.isStopped)) {
      const refused = await held.halt(how, deps.buildToken(`leaving/${ticket}`));

      if (refused !== null) {
        return refused;
      }
    }

    return held.captureDisk(toTagged<FilesID>(ticket), deps.buildHolder(ticket));
  };

  // Ends a move that was begun and could not be offered, and answers why it ended: an abort that came
  // first has its own reason.
  const endBegun = async (ticket: string, refused: Refused): Promise<Refused> => {
    const ended = await deps.transact<Refused['message'] | null>(async (trx, atMs) => {
      const row = await readSendTicket(deps.tables, ticket, trx);

      if (row?.phase === 'preparing') {
        return abortOffer(trx, row, refused, atMs);
      }

      if (row?.phase !== 'aborted') {
        return null;
      }

      // what a step stored after the abort
      await deps.files.dropFiles(trx, { holder: deps.buildHolder(ticket) });

      return row.why;
    });

    if (isRefused(ended)) {
      throw new Error(`the move ${ticket} did not end: ${ended.message}`);
    }

    if (ended === null) {
      return refused;
    }

    const why = ErrorSchema.parse(JSON.parse(ended));

    return buildRefused(why.code, why.message);
  };

  // Runs a part of a move that has claimed its imp. Whatever fails, the claim goes back.
  const withBegun = async <T>(
    ticket: string,
    work: () => Promise<T | Refused>,
  ): Promise<T | Refused> => {
    try {
      const done = await work();

      return isRefused(done) ? await endBegun(ticket, done) : done;
    } catch (error) {
      // the next start gives the claim back, from the ticket
      if (deps.stopping.aborted) {
        throw error;
      }

      const failed = buildRefused('MOVE_FAILED', getErrorMessage(error));

      const ended = await endBegun(ticket, failed);

      if (ended === failed) {
        throw error;
      }

      // an abort that came first took what the work still read, and has its own reason
      return ended;
    }
  };

  const takeImp = async (
    held: DepartingImp,
    ask: SendAsk,
    target: HostFacts,
  ): Promise<Claimed | Refused> => {
    if (!MOVABLE.has(held.state)) {
      return buildRefused(
        'INVALID_STATE',
        `${formatImpRef(ask.imp)} is ${held.state}, and a move takes a running, sleeping or stopped imp`,
        { state: held.state, allowed: [...MOVABLE] },
      );
    }

    const hasMemory = held.state === 'sleeping' && !ask.isStopped;
    const cold = hasMemory ? await held.checkMemory(target) : null;

    if (cold !== null) {
      return cold;
    }

    const ticket = deps.newID();

    const left = await held.listLeft();

    const claimed = await deps.transact((trx, atMs) =>
      claimImp(trx, held, ask, { ticket, hasMemory, left, atMs }),
    );

    if (isRefused(claimed)) {
      return claimed;
    }

    return withBegun(ticket, async () => {
      const refused = await captureImp(held, ask, ticket);

      return refused ?? claimed;
    });
  };

  // Stores the offer, before the target can hear of it. An abort that came first wins, and what the
  // capture stored after it goes.
  const writeOffer = async (claimed: Claimed): Promise<Refused | null> => {
    const ticket = claimed.ticket;

    const index = await deps.offerFiles.readIndex(
      {
        ticket,
        copy: claimed.copy.toJson(),
        ids: [...claimed.copy.files, toTagged<FilesID>(ticket)],
        hasMemory: claimed.hasMemory,
      },
      deps.stopping,
    );

    return deps.transact(async (trx, atMs) => {
      const row = await readSendTicket(deps.tables, ticket, trx);

      invariant(row, `the ticket ${ticket} stays while its move is prepared`);

      if (row.phase !== 'preparing') {
        await deps.files.dropFiles(trx, { holder: deps.buildHolder(ticket) });

        return null;
      }

      await deps.tables.put(trx, 'send_tickets', {
        ...row,
        phase: 'offered',
        moveIndex: JSON.stringify(index),
        changedAtMs: atMs,
      });

      return null;
    });
  };

  // Reads every byte of the files for their digests, so a big imp takes minutes. The ticket says how
  // it ended.
  const offerImp = async (claimed: Claimed): Promise<void> => {
    const refused = await withBegun(claimed.ticket, () => writeOffer(claimed));

    if (!isRefused(refused)) {
      deps.trigger(claimed.ticket);
    }
  };

  return {
    // Begins a move, and answers with its ticket once the imp is stopped and its disk is copied. A
    // refusal leaves the imp as it is, unless it came after the stop.
    sendImp: async (ask: SendAsk): Promise<string | Refused> => {
      if (!deps.takesMoves) {
        return buildRefused('PRECONDITION_FAILED', 'moves are off here: set IMP_MOVE_SETS to true');
      }

      if (ask.to.url === null) {
        return buildRefused(
          'PEER_UNREACHABLE',
          `${ask.to.name} has no URL on record: run impz hosts untrust, then impz hosts trust with --url`,
        );
      }

      const target = await checkTarget(ask);

      if (isRefused(target)) {
        return target;
      }

      const claimed = await departures.withImp(ask.imp.id, ask.by, (held) =>
        takeImp(held, ask, target),
      );

      if (isRefused(claimed)) {
        return claimed;
      }

      deps.runSoon(`offer ${claimed.ticket}`, () => offerImp(claimed));

      return claimed.ticket;
    },

    // At a start: gives back each imp whose move was still being prepared, because the work that
    // prepared it is gone. Every later phase goes on from its ticket.
    endCut: async (): Promise<void> => {
      const rows = await deps.tables
        .select()
        .from('send_tickets')
        .where('phase', '=', 'preparing')
        .list();

      for (const row of rows) {
        const cut = buildRefused('RESTARTED', 'impd restarted before the imp was ready to move');

        const ended = await toSettledResult(endBegun(row.id, cut));

        // one move never keeps impd from its start, and whoever sent it can still give it up
        if (ended.status === 'rejected') {
          deps.log.error('the move of {imp} was cut, and did not end: {error}', {
            ticket: row.id,
            imp: formatImpRef({ name: row.impName, project: row.impProject }),
            error: getErrorMessage(ended.reason),
          });
        }
      }
    },

    // Gives a move up before the hand-over. `check` decides on the ticket as it is in the write.
    abortMove: (ticket: string, check: CheckAbort): Promise<Refused | null> =>
      deps.transact(async (trx, atMs) => {
        const row = await readSendTicket(deps.tables, ticket, trx);

        invariant(row, `the ticket ${ticket} was read before`);

        const denied = await check(trx);

        if (denied !== null || row.phase === 'aborted') {
          return denied;
        }

        return row.phase === 'preparing' || row.phase === 'offered'
          ? abortOffer(trx, row, { code: 'ABORTED', message: 'somebody gave the move up' }, atMs)
          : buildRefused(
              'CONFLICT',
              `${formatImpRef({ name: row.impName, project: row.impProject })} is handed over already, so this move can't be given up`,
            );
      }),

    ...steps,
  };
}

export type Sender = ReturnType<typeof createSender>;
