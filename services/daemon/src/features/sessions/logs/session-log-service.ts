import type { SessionInfo } from '@impz/agent-protocol';
import type { PreviousGeneration, SessionLog, SessionLogRead } from '@impz/api';
import { PreviousGenerationSchema } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import * as z from 'zod';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type {
  GenerationEnd,
  GenerationLog,
  GuestDial,
  LogDeps,
  LogRange,
  SessionTap,
} from '../types';
import { buildLogKey } from './build-log-key';
import { createSessionLogState } from './create-session-log-state';
import { getGenerationBounds } from './get-generation-bounds';
import { makeAppendToLog } from './make-append-to-log';
import { makeCatchUp } from './make-catch-up';
import { makeCloseLogs } from './make-close-logs';
import { makeCreateLiveLog } from './make-create-live-log';
import { makeRunTap } from './make-run-tap';
import type { LiveLog, OpeningTap } from './session-log-machine';
import { toApiSessionLog } from './to-api-session-log';

export interface SessionLogImp {
  readonly id: string;
  readonly state: string;
  readonly dial: GuestDial;
  readonly sessionLogsDir: string;
  readonly checkEnd?: () => Promise<boolean>;
}

type TappedSession = Pick<SessionInfo, 'name' | 'executionGeneration' | 'bootId'>;

interface SessionLogTarget {
  readonly session?: string | undefined;
  readonly executionGeneration?: string | undefined;
}

export interface SessionLogService {
  readonly observe: (imp: SessionLogImp, sessions: readonly SessionInfo[]) => void;
  readonly catchUp: (
    imp: SessionLogImp,
    sessions: readonly SessionInfo[],
    signal: AbortSignal,
  ) => Promise<void>;

  readonly tapNow: (imp: SessionLogImp, session: Readonly<TappedSession>) => void;

  readonly endImp: (imp: SessionLogImp) => Promise<void>;

  readonly forgetImp: (impId: string) => void;

  readonly waitForCloses: (impId: string) => Promise<void>;

  readonly admitImp: (impId: string) => void;

  readonly listLogs: (imp: SessionLogImp, session?: string) => SessionLog[];
  readonly readLog: (imp: SessionLogImp, range: LogRange) => Promise<SessionLogRead | Refused>;
  readonly removeLogs: (imp: SessionLogImp, target: SessionLogTarget) => number;

  readonly sweep: (imps: readonly SessionLogImp[], recover?: boolean) => Promise<void>;

  // Opens no log from here on, and waits for the files that are being opened or ended. Then it
  // writes how far each live log got and lets go of every log. The next impd goes on from there.
  readonly stop: () => Promise<void>;
}

interface SessionLogDeps extends LogDeps {
  readonly onLookDone?: () => void;
}

const NoSessionPreviousSchema = z.object({ previous: PreviousGenerationSchema.optional() });

interface StartNextGenerationOptions {
  readonly imp: SessionLogImp;
  readonly entry: LiveLog;
  readonly tap: SessionTap;
  readonly life: number;
  readonly emitReached: () => void;
}

interface OpenEntryTapOptions {
  readonly imp: SessionLogImp;
  readonly entry: LiveLog;
  readonly life: number;
  readonly opening: OpeningTap;
  readonly emitReached: () => void;
}

export function createSessionLogs(deps: SessionLogDeps): SessionLogService {
  const store = deps.store;
  const ctx = createSessionLogState(deps);

  const progress = new EventTarget();

  const onProgress = () => {
    progress.dispatchEvent(new Event('progress'));
  };

  const loadStoredLogs = async (imp: SessionLogImp, life: number): Promise<boolean> => {
    let loaded = true;

    const readForRecovery = (directory: string) => {
      try {
        return store.readStoredMeta(directory);
      } catch (error) {
        ctx.printError(imp, error);

        loaded = false;

        return null;
      }
    };

    const metas = store.readImpMetas(imp.sessionLogsDir, ctx.readLive(imp.id), readForRecovery);

    for (const meta of metas) {
      const key = buildLogKey(imp.id, meta.executionGeneration);

      if (
        meta.state === 'live' &&
        ctx.findLive(key) === undefined &&
        ctx.findUnsaved(key) === undefined
      ) {
        const options = ctx.buildOptions(imp, meta.executionGeneration);
        let log: GenerationLog;

        try {
          log = await store.loadLog(options, meta);
        } catch (error) {
          ctx.printError(imp, error);

          loaded = false;
          continue;
        }

        if (ctx.isForgotten(imp.id, life)) {
          log.abandon();

          return false;
        }

        ctx.setLive({
          imp,
          generation: meta.executionGeneration,
          session: meta.session,
          log,
          isStopped: meta.stopped !== undefined,
        });
      }
    }

    return loaded;
  };

  const loadImpLogs = (imp: SessionLogImp, life: number): Promise<void> =>
    ctx.runLoad(imp.id, life, () => loadStoredLogs(imp, life));

  const closing = makeCloseLogs(ctx, store, loadImpLogs);
  const createLiveLog = makeCreateLiveLog(ctx, deps);

  const runTap = makeRunTap(ctx, {
    append: makeAppendToLog(ctx, deps),
    log: deps.log,
    onProgress,
  });

  const startNextGeneration = async (options: StartNextGenerationOptions): Promise<void> => {
    const imp = options.imp;
    const entry = options.entry;
    const tap = options.tap;
    const life = options.life;
    const output = tap.output;

    if (output?.continuity !== 'offsets') {
      tap.close();

      return;
    }

    const identity = {
      executionGeneration: output.executionGeneration,
      session: entry.session,
      bootId: output.bootId,
    };

    if (!store.isLogIdentity(identity)) {
      tap.close();

      return;
    }

    await ctx.writeEnd(entry, toPreviousEnd(output.previous, entry.generation));

    if (ctx.isForgotten(imp.id, life)) {
      tap.close();

      return;
    }

    const key = buildLogKey(imp.id, output.executionGeneration);
    const directory = store.locateLog(imp.sessionLogsDir, output.executionGeneration);
    let next: LiveLog | null;

    try {
      if (ctx.isTapped(key) || ctx.isDropped(key) || store.readStoredMeta(directory) !== null) {
        tap.close();

        return;
      }

      ctx.send({ type: 'tap.open', key, slot: tap });

      next = await createLiveLog({
        imp,
        generation: output.executionGeneration,
        session: entry.session,
        bootId: output.bootId,
        life,
      });
    } catch (error) {
      ctx.send({ type: 'tap.release', key, owner: tap });
      tap.close();
      throw error;
    }

    if (next === null || ctx.findTap(key) !== tap) {
      ctx.send({ type: 'tap.release', key, owner: tap });
      tap.close();

      return;
    }

    next.log.setOrigin(output.offset);
    options.emitReached();

    await runTap(imp, next, tap, life);
  };

  const writeGoneEnd = async (entry: LiveLog, errorData: unknown): Promise<void> => {
    const previous = NoSessionPreviousSchema.safeParse(errorData).data?.previous;

    await ctx.writeEnd(entry, toPreviousEnd(previous, entry.generation));
  };

  const openEntryTap = async (options: OpenEntryTapOptions): Promise<void> => {
    const imp = options.imp;
    const entry = options.entry;
    const life = options.life;
    const opening = options.opening;
    const emitReached = options.emitReached;
    const meta = entry.log.readMeta();
    const logEnd = getGenerationBounds(meta).logEnd;

    const resumeFrom =
      meta.segments.length === 0 && logEnd === 0
        ? undefined
        : { executionGeneration: entry.generation, offset: logEnd };

    let tap: SessionTap | Refused;

    try {
      tap = await deps.openTap(imp.dial, entry.session, resumeFrom);
    } catch (error) {
      if (ctx.isForgotten(imp.id, life)) {
        return;
      }

      throw error;
    }

    if (isRefused(tap)) {
      if (!ctx.isForgotten(imp.id, life)) {
        ctx.send({ type: 'tap.release', key: entry.key, owner: opening });

        await writeGoneEnd(entry, tap.data);
      }

      return;
    }

    if (ctx.isForgotten(imp.id, life)) {
      tap.close();

      return;
    }

    const output = tap.output?.continuity === 'offsets' ? tap.output : null;
    const resume = output?.resume;

    if (resume?.kind === 'generation_changed') {
      ctx.send({ type: 'tap.release', key: entry.key, owner: opening });

      await startNextGeneration({ imp, entry, tap, life, emitReached });

      return;
    }

    if (resume?.kind === 'gap') {
      entry.log.skipTo(resume.to);
    } else if (resumeFrom === undefined && output !== null) {
      entry.log.setOrigin(output.offset);
    }

    ctx.send({ type: 'tap.attach', key: entry.key, opening, tap });

    if (ctx.findTap(entry.key) !== tap) {
      tap.close();

      return;
    }

    emitReached();

    await runTap(imp, entry, tap, life);
  };

  const openSessionTap = async (
    imp: SessionLogImp,
    session: Readonly<TappedSession>,
    life: number,
    emitReached: () => void,
  ): Promise<void> => {
    const generation = session.executionGeneration;
    const bootId = session.bootId;

    if (generation === '') {
      return;
    }

    const identity = { executionGeneration: generation, session: session.name, bootId };

    if (!store.isLogIdentity(identity)) {
      return;
    }

    const key = buildLogKey(imp.id, generation);
    const opening: OpeningTap = { opening: true };

    ctx.send({ type: 'tap.open', key, slot: opening });

    if (ctx.findTap(key) !== opening) {
      return;
    }

    try {
      let entry = ctx.findLive(key);

      if (entry === undefined) {
        if (store.readStoredMeta(store.locateLog(imp.sessionLogsDir, generation)) !== null) {
          ctx.send({ type: 'tap.release', key, owner: opening });

          return;
        }

        const created = await createLiveLog({
          imp,
          generation,
          session: session.name,
          bootId,
          life,
        });

        if (created === null) {
          ctx.send({ type: 'tap.release', key, owner: opening });

          return;
        }

        entry = created;
      }

      if (ctx.isForgotten(imp.id, life)) {
        ctx.send({ type: 'tap.release', key, owner: opening });

        return;
      }

      await openEntryTap({ imp, entry, life, opening, emitReached });
    } catch (error) {
      ctx.send({ type: 'tap.release', key, owner: opening });
      throw error;
    }
  };

  const startTap = async (
    imp: SessionLogImp,
    session: Readonly<TappedSession>,
    life: number,
    emitReached: () => void,
  ): Promise<void> => {
    const reached = { isDone: false };

    const emitReachedOnce = (): void => {
      if (!reached.isDone) {
        reached.isDone = true;

        emitReached();
      }
    };

    try {
      await openSessionTap(imp, session, life, emitReachedOnce);
    } finally {
      emitReachedOnce();
    }
  };

  const runInBackground = (
    imp: SessionLogImp,
    task: (emitLookDone: () => void) => Promise<void>,
  ): void => {
    const looked = { isDone: false };

    const emitLookDone = (): void => {
      if (!looked.isDone) {
        looked.isDone = true;
        deps.onLookDone?.();
      }
    };

    ignoreRejection(
      (async () => {
        try {
          await task(emitLookDone);
        } catch (error) {
          ctx.printError(imp, error);
        } finally {
          emitLookDone();
        }
      })(),
      'printError logs the failure',
    );
  };

  const service: SessionLogService = {
    observe: (imp, sessions) => {
      const life = ctx.readLife(imp.id);

      if (imp.state !== 'running' || ctx.isForgotten(imp.id, life)) {
        return;
      }

      runInBackground(imp, async (emitLookDone) => {
        await loadImpLogs(imp, life);

        if (ctx.isForgotten(imp.id, life)) {
          return;
        }

        const listed = new Set(sessions.map((session) => session.executionGeneration));

        store.pruneTombstones(imp.sessionLogsDir, listed);

        for (const entry of ctx.listLive(imp.id)) {
          if (ctx.isForgotten(imp.id, life)) {
            return;
          }

          if (!listed.has(entry.generation) && !ctx.isTapped(entry.key)) {
            await ctx.writeEnd(entry, {});
          }
        }

        const logged = sessions.filter((session) => session.log === true);
        const unreached = { count: logged.length };

        const emitReached = (): void => {
          unreached.count -= 1;

          if (unreached.count === 0) {
            emitLookDone();
          }
        };

        await Promise.all(logged.map((session) => startTap(imp, session, life, emitReached)));
      });
    },

    tapNow: (imp, session) => {
      const life = ctx.readLife(imp.id);

      runInBackground(imp, async (emitLookDone) => {
        await loadImpLogs(imp, life);
        await startTap(imp, session, life, emitLookDone);
      });
    },

    catchUp: makeCatchUp(ctx, store, progress, (imp, sessions) => {
      service.observe(imp, sessions);
    }),

    endImp: closing.endImp,

    forgetImp: (impId) => {
      ctx.send({ type: 'imp.forget', impId });
    },

    waitForCloses: ctx.waitForCloses,

    admitImp: (impId) => {
      ctx.send({ type: 'imp.admit', impId });
    },

    listLogs: (imp, session) =>
      store
        .readImpMetas(imp.sessionLogsDir, ctx.readLive(imp.id))
        .filter((meta) => session === undefined || meta.session === session)
        .toSorted((left, right) => right.startedAt - left.startedAt)
        .map((meta) => toApiSessionLog(meta)),

    readLog: async (imp, range) => {
      const read = await store.readRange(imp.sessionLogsDir, ctx.readLive(imp.id), range);

      if (isRefused(read)) {
        return read;
      }

      return {
        offset: read.offset,
        ...(read.gap !== undefined && { gap: read.gap }),
        data: new Blob([read.data], { type: 'application/octet-stream' }),
        log: toApiSessionLog(read.meta),
      };
    },

    removeLogs: (imp, target) => {
      const doomed = store
        .readImpMetas(imp.sessionLogsDir, ctx.readLive(imp.id))
        .filter(
          (meta) =>
            (target.session === undefined || meta.session === target.session) &&
            (target.executionGeneration === undefined ||
              meta.executionGeneration === target.executionGeneration),
        );

      for (const meta of doomed) {
        const key = buildLogKey(imp.id, meta.executionGeneration);

        if (ctx.findLive(key) !== undefined) {
          ctx.send({ type: 'log.remove', key });
        }

        const unsaved = ctx.findUnsaved(key);

        if (unsaved !== undefined) {
          ctx.send({ type: 'log.release', entry: unsaved });
        }

        store.writeTombstone(imp.sessionLogsDir, meta.executionGeneration);
        store.removeLog(imp.sessionLogsDir, meta.executionGeneration);
      }

      return doomed.length;
    },

    sweep: async (imps, recover = false) => {
      const cutoff = deps.now() - deps.limits.maxAgeMs;

      for (const imp of imps) {
        try {
          await closing.writeUnsavedEnds(imp);

          if (imp.state !== 'running' && imp.state !== 'sleeping') {
            await closing.endImp(imp);
          } else if (recover) {
            await loadImpLogs(imp, ctx.readLife(imp.id));
          }

          store.removeExpiredLogs(imp.sessionLogsDir, ctx.readLive(imp.id), cutoff);
        } catch (error) {
          ctx.printError(imp, error);
        }
      }
    },

    stop: async () => {
      ctx.refuseWork();

      const live = ctx.listEveryLive();

      const commit = async (entry: LiveLog) => {
        try {
          await entry.log.commit();
        } catch (error) {
          ctx.printError({ id: entry.impId }, error);
        }
      };

      await Promise.all([ctx.waitForFileWork(), ...live.map((entry) => commit(entry))]);

      for (const entry of [...live, ...ctx.listEveryUnsaved()]) {
        ctx.send({ type: 'imp.forget', impId: entry.impId });
      }
    },
  };

  return service;
}

function toPreviousEnd(
  previous: PreviousGeneration | undefined,
  generation: string,
): GenerationEnd {
  if (previous?.executionGeneration !== generation) {
    return {};
  }

  return { end: previous.end, exitCode: previous.exitCode };
}
