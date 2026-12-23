import { existsSync } from 'node:fs';
import type { SessionInfo } from '@impz/agent-protocol';
import type { PreviousGeneration, ResumeFrom, SessionLog, SessionLogRead } from '@impz/api';
import { PreviousGenerationSchema } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import * as z from 'zod';
import { openTapStream } from '../../../vm/agent-client/exec-stream';
import type { ExecStream } from '../../../vm/agent-client/exec-stream';
import { isAgentError } from '../../../vm/agent-client/is-agent-error';
import { isAgentLogIdentity } from '../../../vm/agent-client/is-agent-log-identity';
import type { AgentDial } from '../../../vm/imps-contract/agent-dial';
import { buildLogKey } from './build-log-key';
import { createSessionLogState } from './create-session-log-state';
import {
  createGenerationLog,
  getGenerationBounds,
  loadGenerationLog,
  readGenerationMeta,
} from './generation-log';
import type { GenerationEnd, GenerationLog, GenerationLogOptions } from './generation-log';
import { makeApplyImpLimit } from './make-apply-imp-limit';
import { makeCreateLiveLog } from './make-create-live-log';
import { makeRunTap } from './make-run-tap';
import {
  getGenerationDir,
  listTombstones,
  readImpMetas,
  readSessionLogRange,
  removeGenerationDir,
  removeTombstone,
  toApiSessionLog,
  writeTombstone,
} from './read-session-log-range';
import type { SessionLogReadRequest } from './read-session-log-range';
import type { LiveLog, OpeningTap } from './session-log-machine';

export interface SessionLogLimits {
  readonly generationMaxBytes: number;

  readonly impMaxBytes: number;

  readonly impMaxLive: number;

  readonly maxAgeMs: number;
}

export interface SessionLogImp {
  readonly id: string;
  readonly state: string;
  readonly dial: AgentDial;
  readonly sessionLogsDir: string;
}

type TappedSession = Pick<SessionInfo, 'name' | 'executionGeneration' | 'bootId'>;

export interface SessionLogTarget {
  readonly session?: string | undefined;
  readonly executionGeneration?: string | undefined;
}

export interface SessionLogService {
  readonly observe: (imp: SessionLogImp, sessions: readonly SessionInfo[]) => void;

  readonly tapNow: (imp: SessionLogImp, session: Readonly<TappedSession>) => void;

  readonly endImp: (imp: SessionLogImp) => Promise<void>;

  readonly forgetImp: (impId: string) => void;

  readonly waitForCloses: (impId: string) => Promise<void>;

  readonly admitImp: (impId: string) => void;

  readonly listLogs: (imp: SessionLogImp, session?: string) => SessionLog[];
  readonly readLog: (imp: SessionLogImp, request: SessionLogReadRequest) => Promise<SessionLogRead>;
  readonly removeLogs: (imp: SessionLogImp, target: SessionLogTarget) => number;

  readonly sweep: (imps: readonly SessionLogImp[]) => Promise<void>;

  // writes how far each live log got, then lets go of it, and the next impd goes on from there
  readonly stop: () => Promise<void>;
}

interface SessionLogDeps {
  readonly limits: SessionLogLimits;
  readonly requireRoom: (bytes: number) => Promise<void>;
  readonly now: () => number;

  readonly startTimer?: GenerationLogOptions['startTimer'];

  readonly onLookDone?: () => void;
  readonly openTap?: (
    dial: AgentDial,
    session: string,
    resumeFrom?: ResumeFrom,
  ) => Promise<ExecStream>;

  readonly createLog?: typeof createGenerationLog;
}

const NoSessionPreviousSchema = z.object({ previous: PreviousGenerationSchema.optional() });

interface StartNextGenerationOptions {
  readonly imp: SessionLogImp;
  readonly entry: LiveLog;
  readonly tap: Readonly<ExecStream>;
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
  const openTap = deps.openTap ?? openTapStream;
  const createLog = deps.createLog ?? createGenerationLog;
  const ctx = createSessionLogState(deps);

  const loadStoredLogs = async (imp: SessionLogImp, life: number): Promise<void> => {
    for (const meta of readImpMetas(imp.sessionLogsDir, ctx.readLive(imp.id))) {
      const key = buildLogKey(imp.id, meta.executionGeneration);

      if (meta.state === 'live' && ctx.findLive(key) === undefined) {
        const options = ctx.buildOptions(imp, meta.executionGeneration);
        let log: GenerationLog;

        try {
          log = await loadGenerationLog(options, meta);
        } catch (error) {
          ctx.printError(imp, error);
          continue;
        }

        if (ctx.isForgotten(imp.id, life)) {
          log.abandon();

          return;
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
  };

  const loadImpLogs = (imp: SessionLogImp, life: number): Promise<void> =>
    ctx.runLoad(imp.id, life, () => loadStoredLogs(imp, life));

  const applyImpLimit = makeApplyImpLimit(ctx, deps);
  const createLiveLog = makeCreateLiveLog(ctx, { limits: deps.limits, now: deps.now, createLog });
  const runTap = makeRunTap(ctx, { applyImpLimit });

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
      generation: output.executionGeneration,
      session: entry.session,
      bootId: output.bootId,
    };

    if (!isAgentLogIdentity(identity)) {
      tap.close();

      return;
    }

    await ctx.writeEnd(entry, toPreviousEnd(output.previous, entry.generation));

    if (ctx.isForgotten(imp.id, life)) {
      tap.close();

      return;
    }

    const key = buildLogKey(imp.id, output.executionGeneration);
    const directory = getGenerationDir(imp.sessionLogsDir, output.executionGeneration);

    if (ctx.isTapped(key) || ctx.isDropped(key) || readGenerationMeta(directory) !== null) {
      tap.close();

      return;
    }

    ctx.send({ type: 'tap.open', key, slot: tap });

    let next: LiveLog | null;

    try {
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

    let tap: ExecStream;

    try {
      tap = await openTap(imp.dial, entry.session, resumeFrom);
    } catch (error) {
      if (ctx.isForgotten(imp.id, life)) {
        return;
      }

      ctx.send({ type: 'tap.release', key: entry.key, owner: opening });

      if (isAgentError(error, 'NO_SESSION', 'BAD_REQUEST')) {
        await writeGoneEnd(entry, error.data);

        return;
      }

      throw error;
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

    if (!isAgentLogIdentity({ generation, session: session.name, bootId })) {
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
        if (readGenerationMeta(getGenerationDir(imp.sessionLogsDir, generation)) !== null) {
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

  // Never rejects: a stop of the imp does not wait for this, and nothing else handles it.
  const closeImpLogs = async (imp: SessionLogImp): Promise<void> => {
    const life = ctx.readLife(imp.id);

    try {
      await loadImpLogs(imp, life);
    } catch (error) {
      ctx.printError(imp, error);
    }

    for (const entry of ctx.listLive(imp.id)) {
      try {
        await ctx.writeEnd(entry, {});
      } catch (error) {
        ctx.printError(imp, error);
      }
    }

    if (ctx.isForgotten(imp.id, life)) {
      return;
    }

    try {
      for (const generation of listTombstones(imp.sessionLogsDir)) {
        removeTombstone(imp.sessionLogsDir, generation);
      }
    } catch (error) {
      ctx.printError(imp, error);
    }
  };

  const stopImpLogs = (imp: SessionLogImp): Promise<void> =>
    ctx.runClose(imp.id, () => closeImpLogs(imp));

  // only the sweep tries again, so a stop never waits for a disk that refuses the write
  const writeUnsavedEnds = async (imp: SessionLogImp): Promise<void> => {
    for (const entry of ctx.listUnsaved(imp.id)) {
      if (!existsSync(getGenerationDir(imp.sessionLogsDir, entry.generation))) {
        ctx.send({ type: 'log.release', entry });
        continue;
      }

      try {
        await ctx.writeEnd(entry, {});
      } catch (error) {
        ctx.printError(imp, error);
      }
    }
  };

  const removeExpired = (imp: SessionLogImp, cutoff: number): void => {
    for (const meta of readImpMetas(imp.sessionLogsDir, ctx.readLive(imp.id))) {
      if (meta.state === 'ended' && (meta.endedAt ?? 0) < cutoff) {
        removeGenerationDir(imp.sessionLogsDir, meta.executionGeneration);
      }
    }
  };

  return {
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

        for (const generation of listTombstones(imp.sessionLogsDir)) {
          if (!listed.has(generation)) {
            removeTombstone(imp.sessionLogsDir, generation);
          }
        }

        for (const entry of ctx.listLive(imp.id)) {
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

    endImp: stopImpLogs,

    forgetImp: (impId) => {
      ctx.send({ type: 'imp.forget', impId });
    },

    waitForCloses: ctx.waitForCloses,

    admitImp: (impId) => {
      ctx.send({ type: 'imp.admit', impId });
    },

    listLogs: (imp, session) =>
      readImpMetas(imp.sessionLogsDir, ctx.readLive(imp.id))
        .filter((meta) => session === undefined || meta.session === session)
        .toSorted((left, right) => right.startedAt - left.startedAt)
        .map((meta) => toApiSessionLog(meta)),

    readLog: (imp, request) =>
      readSessionLogRange(imp.sessionLogsDir, ctx.readLive(imp.id), request),

    removeLogs: (imp, target) => {
      const doomed = readImpMetas(imp.sessionLogsDir, ctx.readLive(imp.id)).filter(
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

        writeTombstone(imp.sessionLogsDir, meta.executionGeneration);
        removeGenerationDir(imp.sessionLogsDir, meta.executionGeneration);
      }

      return doomed.length;
    },

    sweep: async (imps) => {
      const cutoff = deps.now() - deps.limits.maxAgeMs;

      for (const imp of imps) {
        try {
          await writeUnsavedEnds(imp);

          if (imp.state !== 'running' && imp.state !== 'sleeping') {
            await stopImpLogs(imp);
          }

          removeExpired(imp, cutoff);
        } catch (error) {
          ctx.printError(imp, error);
        }
      }
    },

    stop: async () => {
      const live = ctx.listEveryLive();

      for (const entry of live) {
        try {
          await entry.log.commit();
        } catch (error) {
          ctx.printError({ id: entry.impId }, error);
        }
      }

      for (const entry of live) {
        ctx.send({ type: 'imp.forget', impId: entry.impId });
      }
    },
  };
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
