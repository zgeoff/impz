import { getErrorMessage } from '@impz/shared';
import { createActor } from 'xstate';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildLogKey } from './build-log-key';
import type { GenerationEnd, GenerationLog, GenerationLogOptions } from './generation-log';
import { getGenerationDir } from './read-session-log-range';
import { sessionLogMachine } from './session-log-machine';
import type { LiveLog } from './session-log-machine';
import type { SessionLogImp, SessionLogLimits } from './session-log-service';

export interface SessionLogStateDeps {
  readonly limits: SessionLogLimits;
  readonly requireRoom: (bytes: number) => Promise<void>;
  readonly withRoom?: NonNullable<GenerationLogOptions['withRoom']>;
  readonly now: () => number;
  readonly startTimer?: GenerationLogOptions['startTimer'];
}

export type SessionLogState = ReturnType<typeof createSessionLogState>;

const SEGMENTS_PER_LOG = 2;

interface SetLiveOptions {
  readonly imp: SessionLogImp;
  readonly generation: string;
  readonly session: string;
  readonly log: GenerationLog;
  readonly isStopped?: boolean;
}

export function createSessionLogState(deps: SessionLogStateDeps) {
  const segmentBytes = Math.max(1, Math.floor(deps.limits.generationMaxBytes / SEGMENTS_PER_LOG));
  const actor = createActor(sessionLogMachine);

  actor.on('cap.notice', (notice) => {
    getImpdLogger('session').info(
      'imp {impId}: logs no more sessions: it has {impMaxLive} live logs',
      { impId: notice.impId, impMaxLive: String(deps.limits.impMaxLive) },
    );
  });

  actor.start();

  // the closes under way, which a destroy waits for before it removes the folder they write in
  const closes = new Map<string, Set<Promise<void>>>();

  // the recoveries under way, which a later caller joins, so it never reads a half-loaded imp
  const loads = new Map<string, Promise<void>>();

  // everything that has a file open for a moment, which a stop waits for
  const fileWork = new Set<Promise<unknown>>();

  const shutdown = { isStopping: false };
  const send = actor.send.bind(actor);
  const getContext = () => actor.getSnapshot().context;
  const findLive = (key: string) => getContext().live.get(key);
  const findUnsaved = (key: string) => getContext().unsaved.get(key);
  const findOpen = (key: string) => findLive(key) ?? findUnsaved(key);
  const findTap = (key: string) => getContext().taps.get(key);
  const isTapped = (key: string) => getContext().taps.has(key);
  const isDropped = (key: string) => getContext().dropped.has(key);
  const isRecovered = (impId: string) => getContext().recovered.has(impId);
  const isCurrent = (entry: LiveLog): boolean => findLive(entry.key) === entry;
  const isDestroyed = (impId: string) => getContext().forgotten.has(impId);
  const getLife = (impId: string) => getContext().lives.get(impId) ?? 0;

  const isForgotten = (impId: string, life: number) =>
    shutdown.isStopping || isDestroyed(impId) || getLife(impId) !== life;

  // from here on every imp counts as forgotten, so nothing opens a log or a tap
  const refuseWork = () => {
    shutdown.isStopping = true;
  };

  const runFileWork = async <T>(work: () => Promise<T>): Promise<T> => {
    const running = work();

    fileWork.add(running);

    try {
      return await running;
    } finally {
      fileWork.delete(running);
    }
  };

  const waitForFileWork = async (): Promise<void> => {
    // a close that goes on can start one more write of its own
    while (fileWork.size > 0) {
      await Promise.allSettled(fileWork);
    }
  };

  const countCreating = (impId: string) =>
    [...getContext().creating].filter((key) => key.startsWith(`${impId}/`)).length;

  const buildOptions = (imp: SessionLogImp, generation: string): GenerationLogOptions => ({
    directory: getGenerationDir(imp.sessionLogsDir, generation),
    segmentBytes,
    maxBytes: deps.limits.generationMaxBytes,
    requireRoom: deps.requireRoom,
    ...(deps.withRoom === undefined ? {} : { withRoom: deps.withRoom }),
    now: deps.now,
    ...(deps.startTimer !== undefined && { startTimer: deps.startTimer }),
  });

  const readLive = (impId: string) => (generation: string) =>
    findOpen(buildLogKey(impId, generation))?.log.readMeta() ?? null;

  const listLive = (impId: string) =>
    [...getContext().live.values()].filter((entry) => entry.impId === impId);

  const listEveryLive = () => [...getContext().live.values()];
  const listEveryUnsaved = () => [...getContext().unsaved.values()];

  const listUnsaved = (impId: string) =>
    [...getContext().unsaved.values()].filter((entry) => entry.impId === impId);

  const setLive = (options: SetLiveOptions) => {
    const entry: LiveLog = {
      key: buildLogKey(options.imp.id, options.generation),
      impId: options.imp.id,
      session: options.session,
      generation: options.generation,
      directory: options.imp.sessionLogsDir,
      log: options.log,
    };

    send({ type: 'log.add', entry, isStopped: options.isStopped ?? false });

    return entry;
  };

  const runClose = async (impId: string, close: () => Promise<void>): Promise<void> => {
    const running = runFileWork(close);
    const underWay = closes.get(impId) ?? new Set();

    closes.set(impId, underWay.add(running));

    try {
      await running;
    } finally {
      underWay.delete(running);

      if (underWay.size === 0) {
        closes.delete(impId);
      }
    }
  };

  const waitForCloses = async (impId: string): Promise<void> => {
    await Promise.allSettled(closes.get(impId) ?? new Set<Promise<void>>());
  };

  const runLoad = (impId: string, life: number, load: () => Promise<boolean>): Promise<void> => {
    const key = `${impId}/${String(life)}`;
    const underWay = loads.get(key);

    if (underWay !== undefined) {
      return underWay;
    }

    if (isRecovered(impId) || isForgotten(impId, life)) {
      return Promise.resolve();
    }

    const loadOnce = async () => {
      try {
        const loaded = await load();

        if (loaded && !isForgotten(impId, life)) {
          send({ type: 'imp.recover', impId });
        }
      } finally {
        loads.delete(key);
      }
    };

    const loading = runFileWork(loadOnce);

    loads.set(key, loading);

    return loading;
  };

  const writeEnd = (entry: LiveLog, end: GenerationEnd): Promise<void> => {
    const life = getLife(entry.impId);

    return runClose(entry.impId, async () => {
      send({ type: 'log.end', entry });

      try {
        await entry.log.finish(end);
      } catch (error) {
        if (isForgotten(entry.impId, life)) {
          entry.log.abandon();
        } else {
          send({ type: 'log.keep', entry });
        }

        throw error;
      }

      send({ type: 'log.release', entry });
    });
  };

  return {
    send,
    findLive,
    findUnsaved,
    findTap,
    isTapped,
    isDropped,
    isCurrent,
    isDestroyed,
    readLife: getLife,
    isForgotten,
    countCreating,
    buildOptions,
    readLive,
    listLive,
    listEveryLive,
    listEveryUnsaved,
    listUnsaved,
    refuseWork,
    runFileWork,
    waitForFileWork,
    printError,
    setLive,
    runClose,
    waitForCloses,
    runLoad,
    writeEnd,
    segmentBytes,
  };
}

function printError(imp: Pick<SessionLogImp, 'id'>, error: unknown): void {
  getImpdLogger('session').warning('session logs of imp {id}: {error}', {
    id: imp.id,
    error: getErrorMessage(error),
  });
}
