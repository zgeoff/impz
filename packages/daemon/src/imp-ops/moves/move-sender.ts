import { formatImpRef } from '@impz/api';
import type { MovePlan, MoveStatus, WarmHost } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { Imps } from '../../imps/imps/imp-service';
import type { EgressService } from '../../network/egress/egress-service';
import { listImps, readImpById, updateImpMove } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import {
  readMoveSend,
  removeMoveSend,
  updateMoveSend,
  updateMoveSendStep,
} from '../../platform/db/read-move-send';
import { readMoveTicket } from '../../platform/db/read-move-ticket';
import type { LiveGuard } from '../../platform/db/types';
import {
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { StartTimer } from '../../platform/process/start-timer';
import type { SleepMemory } from '../../vm/sleep/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpGrants } from '../imp-grants';
import type { ImpOpsConfig } from '../imp-ops-config';
import { abortTicketedImp } from './abort-ticketed-imp';
import { buildMoveStatus } from './build-move-status';
import type { PeerRanges } from './build-peer-ranges';
import { buildPublicError } from './build-public-error';
import { findReceiptImpId } from './build-ticket-header';
import { buildUnsignedSendError } from './build-unsigned-send-error';
import type { SendTickets } from './create-send-tickets';
import type { ConnectMovePeer } from './move-peer';
import { MOVE_START_KIND } from './move-start-kind';
import { OfferRefusalError } from './offer-refusal-error';
import type { PeerSigner } from './peer-signer';
import { pickSendRecovery } from './pick-send-recovery';
import { removeSentCopy } from './remove-sent-copy';
import { removeMarkOrAbortTicket } from './remove-unticketed-mark';
import { requireNoSendTicket } from './require-no-send-ticket';
import { requirePeerAddress } from './require-peer-address';
import { requirePeerIssuer } from './require-peer-issuer';
import { requireRecordedIssuer } from './require-recorded-issuer';
import { requireSignedSend } from './require-signed-send';
import { runMoveSend } from './run-move-send';
import type { SendTarget } from './run-move-send';
import { sendMoveAbort } from './send-move-abort';
import { startHaltedAgain } from './start-halted-again';
import { withPeerError } from './with-peer-error';
import { writeHaltedMark } from './write-halted-mark';
import { writeSendPlan } from './write-send-plan';
import type { PrepareOptions } from './write-send-plan';

export interface MoveSender {
  readonly prepare: (target: ImpTarget, options: PrepareOptions) => Promise<MovePlan>;

  // `guard` of send, resume and abort runs after the call reads the imp's move state and before its
  // first effect

  // `peer` is the target's issuer, which the source trusts; a call without one is refused
  readonly send: (
    target: ImpTarget,
    to: string,
    ticket: string,
    options: Readonly<{ peer: string | undefined; guard?: LiveGuard }>,
  ) => Promise<MoveStatus>;
  readonly readStatus: (target: ImpTarget) => Promise<MoveStatus>;

  // a new ticket needs the target's issuer as `peer`; with no ticket, the send's own is used
  readonly resume: (
    target: ImpTarget,
    ticket: string | undefined,
    peer: string | undefined,
    guard?: LiveGuard,
  ) => Promise<MoveStatus>;
  readonly abort: (target: ImpTarget, guard?: LiveGuard) => Promise<MoveStatus>;
  readonly recover: () => Promise<void>;
  readonly waitForRecovery: () => Promise<void>;
}

export interface MoveSenderDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet'>;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: Pick<
    StorageBackend,
    'kind' | 'openMoveSource' | 'resolveImpPaths' | 'openPart'
  >;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly imps: Pick<
    Imps,
    | 'lockImp'
    | 'haltImp'
    | 'destroyImp'
    | 'startImp'
    | 'requireRunningImp'
    | 'requireUnleased'
    | 'endForcedLeases'
  >;
  readonly grants: Pick<ImpGrants, 'listGrantDetails'>;
  readonly egress: Pick<EgressService, 'readPolicy' | 'readAnswers'>;
  readonly ranges: PeerRanges;

  // the sender's tickets, which hold the imps that they name apart from the stream path
  readonly tickets: Pick<SendTickets, 'readImpTicket' | 'readStatusTicket' | 'abortTicket'>;
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;
  readonly releaseName: () => Promise<void>;
  readonly connectPeer: ConnectMovePeer;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly startPeerDeadline?: StartTimer;
  readonly signer: PeerSigner;
  readonly partBytes?: number;
  readonly now: () => number;
}

interface SendTask {
  readonly abort: AbortController;
  done: Promise<void>;
  sentBytes: number;
  totalBytes: number;
  error: string | null;
  isDone: boolean;
}

type SentRow = NonNullable<Awaited<ReturnType<typeof readMoveSend>>>;

export function createMoveSender(deps: MoveSenderDeps): MoveSender {
  const tasks = new Map<string, SendTask>();
  const finished = new Map<string, { readonly error: string | null; readonly isDone: boolean }>();

  const requireImp = async (target: ImpTarget): Promise<ImpRecord> => {
    const imp = await readImpByTarget(deps.db, target);

    if (imp === undefined) {
      throw buildNotFoundError('imp', formatImpTarget(target));
    }

    return imp;
  };

  const runCommit = async (
    imp: ImpRecord,
    peer: string,
    ticket: string,
    issuer: string,
  ): Promise<void> => {
    // The ticket may belong to another move: only the imp that the saved receipt names goes. With
    // no readable receipt there is nothing to compare the reply with, so nothing is committed.
    const saved = await readMoveSend(deps.db, imp.id);

    const sentImpId = findReceiptImpId(saved?.receipt ?? null);

    if (sentImpId === null) {
      throw new Error(
        `commit: no saved receipt names the imp that this send put on the target, so the copy of ${formatImpRef(imp)} here stays and nothing is committed`,
      );
    }

    await deps.releaseName().catch((error: unknown) => {
      getImpdLogger('move')
        .with({ imp: imp.name })
        .warning('tailnet name not released yet: {error}', { error: getErrorMessage(error) });
    });

    const reply = await deps.connectPeer({ peer, ticket, issuer }).commit();

    if (!reply.isCommitted) {
      throw new Error('commit: the target did not commit');
    }

    if (reply.impId !== sentImpId) {
      throw new Error(
        `commit: the target committed ${reply.impId ?? 'an imp it did not name'}, not ${formatImpRef(imp)} (${sentImpId}); this ticket belongs to another move, so the copy here stays`,
      );
    }

    // the reply names this imp, so the ticket is the move's own; saved before the copy goes
    await updateMoveSend(deps.db, imp.id, { ticket, peer_issuer: issuer });
    await removeSentCopy(deps, imp);

    getImpdLogger('move')
      .with({ imp: imp.name })
      .info('committed on {peer}; the copy here is gone', { peer });
  };

  const runCommitAfterRestart = async (
    imp: ImpRecord,
    peer: string,
    ticket: string,
    issuer: string,
  ) => {
    try {
      await runCommit(imp, peer, ticket, issuer);
    } catch (error) {
      getImpdLogger('move')
        .with({ imp: imp.name })
        .warning('commit after restart: {error}', { error: getErrorMessage(error) });
    }
  };

  const removeMark = async (imp: ImpRecord): Promise<void> => {
    await updateImpMove(deps.db, imp.id, null);
    await removeMoveSend(deps.db, imp.id);
  };

  const resetSend = async (
    imp: ImpRecord,
    send: Readonly<{ peer: string | null; ticket: string | null; issuer: string | null }>,
  ): Promise<boolean> => {
    const peer = send.peer;
    const ticket = send.ticket;
    const issuer = send.issuer;

    // a send that never reached its target has nothing there to undo
    if (peer === null || ticket === null) {
      await removeMark(imp);

      return true;
    }

    // A send from before moves were signed records no host to ask, and its target may have
    // committed already, so the mark stays until the operator learns the outcome.
    if (issuer === null) {
      const message = buildUnsignedSendError(imp.name);

      await updateMoveSend(deps.db, imp.id, { error: message });

      getImpdLogger('move').with({ imp: imp.name }).warning('{message}', { message });

      return false;
    }

    try {
      await sendMoveAbort(deps.connectPeer({ peer, ticket, issuer }), imp);
    } catch (error) {
      const message = `the target did not confirm the abort (${getErrorMessage(error)}); run impz move ${imp.name} <host> --abort`;

      await updateMoveSend(deps.db, imp.id, { error: message });

      getImpdLogger('move').with({ imp: imp.name }).warning('{message}', { message });

      return false;
    }

    await removeMark(imp);

    return true;
  };

  const startSend = async (imp: ImpRecord, target: SendTarget, send: SentRow): Promise<void> => {
    const peer = target.peer;
    const ticket = target.ticket;
    const issuer = target.issuer;

    await updateMoveSendStep(deps.db, imp.id, 'streaming', {
      peer_url: peer,
      ticket,
      peer_issuer: issuer,
    });

    const task: SendTask = {
      abort: new AbortController(),
      done: Promise.resolve(),
      sentBytes: 0,
      totalBytes: send.total_bytes,
      error: null,
      isDone: false,
    };

    const run = async (): Promise<void> => {
      try {
        await runMoveSend(deps, imp, target, {
          signal: task.abort.signal,
          onData: (bytes) => {
            task.sentBytes += bytes;
          },
        });

        await runCommit(imp, peer, ticket, issuer);

        task.isDone = true;
      } catch (error) {
        const message = getErrorMessage(error);

        getImpdLogger('move').with({ imp: imp.name }).warning('{message}', { message });

        const fresh = await readImpById(deps.db, imp.id);

        if (fresh?.moveState === 'sending') {
          await resetSend(imp, { peer, ticket, issuer });
        }

        if (error instanceof OfferRefusalError && send.halted === 1) {
          await startHaltedAgain(deps, imp);
        }

        task.error = message;
      } finally {
        finished.set(imp.id, { error: task.error, isDone: task.isDone });
        tasks.delete(imp.id);
      }
    };

    tasks.set(imp.id, task);

    task.done = run();
  };

  const readStatusOf = async (imp: ImpRecord): Promise<MoveStatus> => {
    // A failed send sets its error and leaves the map in one tick, after the abort
    // wrote the row's; a copy taken after the await could show the task's error
    // while a later read shows the row's.
    const running = tasks.get(imp.id);
    const task = running === undefined ? undefined : { ...running };

    const [row, ticket, received] = await Promise.all([
      readMoveSend(deps.db, imp.id),
      deps.tickets.readStatusTicket(imp.id),
      imp.moveTicketId === null ? undefined : readMoveTicket(deps.db, imp.moveTicketId),
    ]);

    const last = finished.get(imp.id);

    return buildMoveStatus({ imp, task, row, last, ticket, received });
  };

  const writeSendMark = async (
    imp: LockedImp,
    options: PrepareOptions,
    marks: Readonly<{ isWarm: boolean; isHalted: boolean }>,
  ): Promise<MovePlan> => {
    const plan = await writeSendPlan(deps, imp, options, marks);

    finished.delete(imp.id);

    return plan;
  };

  const recovery: { last: Promise<void> } = { last: Promise.resolve() };

  const runRecover = async (): Promise<void> => {
    try {
      const starts = await readOpenOperations(deps.db, { kind: MOVE_START_KIND });

      for (const imp of await listImps(deps.db)) {
        if (starts.some((start) => start.targetId === imp.id)) {
          continue;
        }

        const ticket = await deps.tickets.readImpTicket(imp.id);

        if (ticket !== undefined) {
          getImpdLogger('move')
            .with({ imp: imp.name })
            .info('a ticketed send is left to its ticket after a restart');

          continue;
        }

        const row = await readMoveSend(deps.db, imp.id);

        await recoverSend(imp, row);
      }
    } catch (error) {
      getImpdLogger('move').warning('recovery after a restart failed: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  const recoverSend = async (imp: ImpRecord, row: SentRow | undefined): Promise<void> => {
    const log = getImpdLogger('move').with({ imp: imp.name });

    await match(pickSendRecovery(imp.moveState, row?.step))
      .with('unmark', () => removeMark(imp))
      .with('wait', () => {
        log.info('a prepared send waits for its send after a restart');
      })
      .with('abort', async () => {
        const isUndone = await resetSend(imp, {
          peer: row?.peer_url ?? null,
          ticket: row?.ticket ?? null,
          issuer: row?.peer_issuer ?? null,
        });

        if (isUndone) {
          log.info('a send cut short by a restart was undone');
        }
      })
      .with('commit', async () => {
        invariant(row !== undefined && row.peer_url !== null && row.ticket !== null);

        // A restart between the step and the mark leaves a checked receipt on an imp still sending.
        const moved =
          imp.moveState === 'moved' ? imp : await updateImpMove(deps.db, imp.id, 'moved');

        if (row.peer_issuer === null) {
          log.warning(
            'a send from before signed moves cannot commit: run impz move {name} <host> --resume',
            { name: imp.name },
          );

          return;
        }

        await runCommitAfterRestart(moved, row.peer_url, row.ticket, row.peer_issuer);
      })
      .with('none', () => {})
      .exhaustive();
  };

  return {
    prepare: async (target, options) => {
      const existing = await readImpByTarget(deps.db, target);

      if (existing !== undefined) {
        await requireNoSendTicket(deps.tickets, existing);
      }

      return deps.imps.lockImp(target, async (imp) => {
        if (imp.publicAuth !== null) {
          throw buildPublicError(formatImpRef(imp));
        }

        const isWarm = imp.state === 'sleeping' && !options.stop;

        if (isWarm || imp.state === 'stopped') {
          return writeSendMark(imp, options, { isWarm, isHalted: false });
        }

        if (imp.state !== 'running' && imp.state !== 'sleeping') {
          throw buildInvalidStateError(imp.state, ['stopped'], 'move');
        }

        if (!options.stop) {
          throw buildInvalidStateError(imp.state, ['stopped', 'sleeping'], 'move');
        }

        await deps.imps.requireUnleased(imp, options.force);

        const stopped = await deps.imps.haltImp(imp);

        return writeHaltedMark(deps, {
          imp,
          stopped,
          force: options.force,
          writeMark: (isHalted) => writeSendMark(stopped, options, { isWarm: false, isHalted }),
          removeMark: () => removeMark(imp),
        });
      });
    },

    send: async (target, to, ticket, options) => {
      const peerIssuer = options.peer;
      const guard = options.guard;
      const peer = requirePeerAddress(deps.ranges, to);

      const issuer = await requirePeerIssuer(deps.signer, peerIssuer);
      const imp = await requireImp(target);

      await requireNoSendTicket(deps.tickets, imp);

      const name = formatImpRef(imp);

      const row = await readMoveSend(deps.db, imp.id);

      if (
        imp.moveState !== 'sending' ||
        row === undefined ||
        row.step === 'sent' ||
        tasks.has(imp.id)
      ) {
        throw new ImpdError('CONFLICT', {
          message: `${name} is not prepared for a send: run moves.prepare first`,
          data: { kind: 'imp' as const, name },
        });
      }

      await guard?.();
      await startSend(imp, { peer, ticket, issuer, mode: row.mode, isWarm: row.warm === 1 }, row);

      return readStatusOf(imp);
    },

    readStatus: async (target) => {
      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        return { state: null, peer: null, sentBytes: 0, totalBytes: 0, isDone: true, error: null };
      }

      return readStatusOf(imp);
    },

    resume: async (target, ticket, peerIssuer, guard) => {
      const imp = await requireImp(target);

      await requireNoSendTicket(deps.tickets, imp);

      const name = formatImpRef(imp);

      const row = await readMoveSend(deps.db, imp.id);

      const useTicket = ticket ?? row?.ticket ?? null;

      if (row === undefined || row.peer_url === null || useTicket === null) {
        throw new ImpdError('CONFLICT', {
          message: `${name} has no move to resume`,
          data: { kind: 'imp' as const, name },
        });
      }

      // a new ticket comes with the issuer of the host that minted it
      const issuer =
        ticket === undefined
          ? requireRecordedIssuer(name, row.peer_issuer)
          : await requirePeerIssuer(deps.signer, peerIssuer);

      await guard?.();

      if (imp.moveState === 'moved') {
        await withPeerError(() => runCommit(imp, row.peer_url ?? '', useTicket, issuer));

        return {
          state: null,
          peer: row.peer_url,
          sentBytes: 0,
          totalBytes: 0,
          isDone: true,
          error: null,
        };
      }

      if (imp.moveState === 'sending' && !tasks.has(imp.id) && ticket !== undefined) {
        await startSend(
          imp,
          { peer: row.peer_url, ticket, issuer, mode: row.mode, isWarm: row.warm === 1 },
          row,
        );

        return readStatusOf(imp);
      }

      return readStatusOf(imp);
    },

    abort: async (target, guard) => {
      const imp = await requireImp(target);
      const sendTicket = await deps.tickets.readImpTicket(imp.id);

      if (sendTicket !== undefined) {
        await guard?.();
        await abortTicketedImp(deps.tickets, imp, sendTicket);

        const aborted = await readImpById(deps.db, imp.id);

        return readStatusOf(aborted ?? imp);
      }

      const task = tasks.get(imp.id);

      // each branch runs the call's one check right before its first effect
      if (task !== undefined) {
        await guard?.();

        task.abort.abort();

        await task.done;

        const fresh = await readImpById(deps.db, imp.id);

        return readStatusOf(fresh ?? imp);
      }

      const row = await readMoveSend(deps.db, imp.id);

      await guard?.();

      const peer = row?.peer_url ?? null;
      const ticket = row?.ticket ?? null;
      const issuer = row?.peer_issuer ?? null;
      const isMarked = imp.moveState === 'sending' || imp.moveState === 'moved';

      if (isMarked) {
        requireSignedSend(imp, row);
      }

      if (isMarked && peer !== null && ticket !== null && issuer !== null) {
        const outcome = await withPeerError(() =>
          sendMoveAbort(deps.connectPeer({ peer, ticket, issuer }), imp),
        );

        if (outcome === 'committed') {
          await withPeerError(() => runCommit(imp, peer, ticket, issuer));

          return { state: null, peer, sentBytes: 0, totalBytes: 0, isDone: true, error: null };
        }
      }

      if (isMarked) {
        await removeMarkOrAbortTicket(deps, imp);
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
