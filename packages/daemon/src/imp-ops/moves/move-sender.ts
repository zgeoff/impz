import { formatImpRef } from '@impz/api';
import type { MovePlan, MoveState, MoveStatus, WarmHost } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { Imps } from '../../imps/imps/imp-service';
import type { EgressService } from '../../network/egress/egress-service';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { listImps, readImpById, updateImpMove } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { MoveSendStep } from '../../platform/db/move-send-steps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import {
  readMoveSend,
  removeMoveSend,
  updateMoveSend,
  updateMoveSendStep,
  writeMoveSend,
} from '../../platform/db/read-move-send';
import type { LiveGuard } from '../../platform/db/types';
import {
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { StartTimer } from '../../platform/process/start-timer';
import type { SleepMemory } from '../../vm/sleep/types';
import type { MoveMode, StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpGrants } from '../imp-grants';
import type { ImpOpsConfig } from '../imp-ops-config';
import { parsePeerUrlAddress } from './build-peer-ranges';
import type { PeerRanges } from './build-peer-ranges';
import { checkWarmMove } from './check-warm-move';
import { countMoveBytes } from './count-move-bytes';
import type { ConnectMovePeer } from './move-peer';
import { OfferRefusalError } from './offer-refusal-error';
import { requireSleepMemory } from './require-sleep-memory';
import { runMoveSend } from './run-move-send';
import type { SendTarget } from './run-move-send';
import { sendMoveAbort } from './send-move-abort';

interface PrepareOptions {
  readonly stop: boolean;
  readonly force: boolean;
  readonly targetStorage: 'xfs' | 'zfs';
  readonly target: WarmHost | null;
}

export interface MoveSender {
  readonly prepare: (target: ImpTarget, options: PrepareOptions) => Promise<MovePlan>;

  // `guard` of send, resume and abort runs after the call reads the imp's move state and before its
  // first effect
  readonly send: (
    target: ImpTarget,
    to: string,
    ticket: string,
    guard?: LiveGuard,
  ) => Promise<MoveStatus>;
  readonly readStatus: (target: ImpTarget) => Promise<MoveStatus>;
  readonly resume: (
    target: ImpTarget,
    ticket: string | undefined,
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
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;
  readonly releaseName: () => Promise<void>;
  readonly connectPeer: ConnectMovePeer;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly startPeerDeadline?: StartTimer;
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

  const runCommit = async (imp: ImpRecord, peer: string, ticket: string): Promise<void> => {
    await deps.releaseName().catch((error: unknown) => {
      getImpdLogger('move')
        .with({ imp: imp.name })
        .warning('tailnet name not released yet: {error}', { error: getErrorMessage(error) });
    });

    const reply = await deps.connectPeer({ peer, ticket }).commit();

    if (!reply.isCommitted) {
      throw new Error('commit: the target did not commit');
    }

    try {
      await deps.imps.destroyImp({ kind: 'resolved', imp }, { isMove: true });
    } catch (error) {
      if (!isImpdError(error, 'NOT_FOUND')) {
        throw error;
      }
    }

    await removeMoveSend(deps.db, imp.id);

    getImpdLogger('move')
      .with({ imp: imp.name })
      .info('committed on {peer}; the copy here is gone', { peer });
  };

  const runCommitAfterRestart = async (imp: ImpRecord, peer: string, ticket: string) => {
    try {
      await runCommit(imp, peer, ticket);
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
    peer: string | null,
    ticket: string | null,
  ): Promise<boolean> => {
    if (peer === null || ticket === null) {
      await removeMark(imp);

      return true;
    }

    try {
      await sendMoveAbort(deps.connectPeer({ peer, ticket }), imp);
    } catch (error) {
      const message = `the target did not confirm the abort (${getErrorMessage(error)}); run impz move ${imp.name} <host> --abort`;

      await updateMoveSend(deps.db, imp.id, { error: message });

      getImpdLogger('move').with({ imp: imp.name }).warning('{message}', { message });

      return false;
    }

    await removeMark(imp);

    return true;
  };

  const startHaltedAgain = async (imp: ImpRecord): Promise<void> => {
    try {
      await deps.imps.startImp({ kind: 'resolved', imp });
    } catch (error) {
      getImpdLogger('move')
        .with({ imp: imp.name })
        .warning('could not start it again: {error}', { error: getErrorMessage(error) });
    }
  };

  const startSend = async (imp: ImpRecord, target: SendTarget, send: SentRow): Promise<void> => {
    const peer = target.peer;
    const ticket = target.ticket;

    await updateMoveSendStep(deps.db, imp.id, 'streaming', { peer_url: peer, ticket });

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

        await runCommit(imp, peer, ticket);

        task.isDone = true;
      } catch (error) {
        const message = getErrorMessage(error);

        getImpdLogger('move').with({ imp: imp.name }).warning('{message}', { message });

        const fresh = await readImpById(deps.db, imp.id);

        if (fresh?.moveState === 'sending') {
          await resetSend(imp, peer, ticket);
        }

        if (error instanceof OfferRefusalError && send.halted === 1) {
          await startHaltedAgain(imp);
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

    const row = await readMoveSend(deps.db, imp.id);

    const last = finished.get(imp.id);

    return {
      state: imp.moveState,
      peer: row?.peer_url ?? null,
      sentBytes: task?.sentBytes ?? 0,
      totalBytes: task?.totalBytes ?? row?.total_bytes ?? 0,
      isDone: task?.isDone ?? last?.isDone ?? false,
      error: task?.error ?? row?.error ?? last?.error ?? null,
    };
  };

  const writeSendMark = async (
    imp: LockedImp,
    options: PrepareOptions,
    marks: Readonly<{ isWarm: boolean; isHalted: boolean }>,
  ): Promise<MovePlan> => {
    const isWarm = marks.isWarm;
    const memory = isWarm ? await requireSleepMemory(deps, imp) : null;

    const warm =
      memory === null ? null : await checkWarmMove(deps, imp, memory.meta, options.target);

    const isZfs = deps.storage.kind === 'zfs' && options.targetStorage === 'zfs';
    const mode: MoveMode = isZfs ? 'zfs' : 'files';

    const bytes = await countMoveBytes(deps, imp, mode, memory);

    await writeMoveSend(deps.db, {
      imp_id: imp.id,
      peer_url: null,
      ticket: null,
      total_bytes: bytes,
      mode,
      warm: isWarm ? 1 : 0,
      halted: marks.isHalted ? 1 : 0,
      receipt: null,
      error: null,
      created_at: deps.now(),
    });

    const marked = await updateImpMove(deps.db, imp.id, 'sending');

    if (marked.publicAuth !== null) {
      await removeMark(imp);

      throw buildPublicError(imp.name);
    }

    finished.delete(imp.id);

    const checkpoints = await listCheckpoints(deps.db, imp.id);

    return { bytes, checkpoints: checkpoints.length, warm };
  };

  const writeHaltedMark = async (
    imp: LockedImp,
    stopped: LockedImp,
    options: PrepareOptions,
  ): Promise<MovePlan> => {
    const isHalted = imp.state === 'running';

    try {
      const plan = await writeSendMark(stopped, options, { isWarm: false, isHalted });

      if (options.force) {
        await deps.imps.endForcedLeases(stopped);
      }

      return plan;
    } catch (error) {
      await removeMark(imp);

      if (isHalted) {
        await deps.imps.requireRunningImp(stopped).catch((startError: unknown) => {
          getImpdLogger('move')
            .with({ imp: imp.name })
            .warning('could not start it again: {error}', { error: getErrorMessage(startError) });
        });
      }

      throw error;
    }
  };

  const requirePeer = (to: string): string => {
    const address = parsePeerUrlAddress(to);

    if (address === null || !deps.ranges.isAllowed(address)) {
      throw new ImpdError('BAD_REQUEST', {
        message: `${to}: a move goes only to a literal tailnet address`,
      });
    }

    return to;
  };

  const recovery: { last: Promise<void> } = { last: Promise.resolve() };

  const runRecover = async (): Promise<void> => {
    try {
      for (const imp of await listImps(deps.db)) {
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
        const isUndone = await resetSend(imp, row?.peer_url ?? null, row?.ticket ?? null);

        if (isUndone) {
          log.info('a send cut short by a restart was undone');
        }
      })
      .with('commit', async () => {
        invariant(row !== undefined && row.peer_url !== null && row.ticket !== null);

        // A restart between the step and the mark leaves a checked receipt on an imp still sending.
        const moved =
          imp.moveState === 'moved' ? imp : await updateImpMove(deps.db, imp.id, 'moved');

        await runCommitAfterRestart(moved, row.peer_url, row.ticket);
      })
      .with('none', () => {})
      .exhaustive();
  };

  return {
    prepare: (target, options) =>
      deps.imps.lockImp(target, async (imp) => {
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

        return writeHaltedMark(imp, stopped, options);
      }),

    send: async (target, to, ticket, guard) => {
      const peer = requirePeer(to);

      const imp = await requireImp(target);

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
      await startSend(imp, { peer, ticket, mode: row.mode, isWarm: row.warm === 1 }, row);

      return readStatusOf(imp);
    },

    readStatus: async (target) => {
      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        return { state: null, peer: null, sentBytes: 0, totalBytes: 0, isDone: true, error: null };
      }

      return readStatusOf(imp);
    },

    resume: async (target, ticket, guard) => {
      const imp = await requireImp(target);

      const name = formatImpRef(imp);

      const row = await readMoveSend(deps.db, imp.id);

      const useTicket = ticket ?? row?.ticket ?? null;

      if (row === undefined || row.peer_url === null || useTicket === null) {
        throw new ImpdError('CONFLICT', {
          message: `${name} has no move to resume`,
          data: { kind: 'imp' as const, name },
        });
      }

      await guard?.();

      if (ticket !== undefined) {
        await updateMoveSend(deps.db, imp.id, { ticket });
      }

      if (imp.moveState === 'moved') {
        await withPeerError(() => runCommit(imp, row.peer_url ?? '', useTicket));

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
          { peer: row.peer_url, ticket, mode: row.mode, isWarm: row.warm === 1 },
          row,
        );

        return readStatusOf(imp);
      }

      return readStatusOf(imp);
    },

    abort: async (target, guard) => {
      const imp = await requireImp(target);

      await guard?.();

      const task = tasks.get(imp.id);

      if (task !== undefined) {
        task.abort.abort();

        await task.done;

        const fresh = await readImpById(deps.db, imp.id);

        return readStatusOf(fresh ?? imp);
      }

      const row = await readMoveSend(deps.db, imp.id);

      // the read awaits, so the credential is checked again before the peer hears of the abort
      await guard?.();

      const peer = row?.peer_url ?? null;
      const ticket = row?.ticket ?? null;
      const isMarked = imp.moveState === 'sending' || imp.moveState === 'moved';

      if (isMarked && peer !== null && ticket !== null) {
        const outcome = await withPeerError(() =>
          sendMoveAbort(deps.connectPeer({ peer, ticket }), imp),
        );

        if (outcome === 'committed') {
          await withPeerError(() => runCommit(imp, peer, ticket));

          return { state: null, peer, sentBytes: 0, totalBytes: 0, isDone: true, error: null };
        }
      }

      if (isMarked) {
        await removeMark(imp);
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

function buildPublicError(name: string) {
  return new ImpdError('PRECONDITION_FAILED', {
    message: `${name} is public: run impz unexpose ${name} first, and impz expose on the target after the move`,
  });
}

type SendRecovery = 'unmark' | 'wait' | 'abort' | 'commit' | 'none';

function pickSendRecovery(
  moveState: MoveState | null,
  step: MoveSendStep | undefined,
): SendRecovery {
  if (moveState === 'sending') {
    return match(step)
      .with(undefined, () => 'unmark' as const)
      .with('prepared', () => 'wait' as const)
      .with('streaming', () => 'abort' as const)
      .with('sent', () => 'commit' as const)
      .exhaustive();
  }

  return moveState === 'moved' && step === 'sent' ? 'commit' : 'none';
}

async function withPeerError<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ImpdError) {
      throw error;
    }

    throw new ImpdError('BAD_GATEWAY', { message: getErrorMessage(error), cause: error });
  }
}
