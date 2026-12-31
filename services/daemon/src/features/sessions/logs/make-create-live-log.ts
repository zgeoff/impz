import type { GenerationLog, LogDeps } from '../types';
import { buildLogKey } from './build-log-key';
import type { SessionLogState } from './create-session-log-state';
import type { LiveLog } from './session-log-machine';
import type { SessionLogImp } from './session-log-service';

interface CreateLiveLogOptions {
  readonly imp: SessionLogImp;
  readonly generation: string;
  readonly session: string;
  readonly bootId: string;
  readonly life: number;
}

export function makeCreateLiveLog(
  ctx: SessionLogState,
  deps: Pick<LogDeps, 'limits' | 'store' | 'now'>,
): (options: CreateLiveLogOptions) => Promise<LiveLog | null> {
  const store = deps.store;

  const createLiveLog = async (options: CreateLiveLogOptions): Promise<LiveLog | null> => {
    const imp = options.imp;
    const generation = options.generation;
    const session = options.session;
    const identity = { session, executionGeneration: generation, bootId: options.bootId };
    const key = buildLogKey(imp.id, generation);

    if (!store.isLogIdentity(identity)) {
      return null;
    }

    if (
      ctx.isForgotten(imp.id, options.life) ||
      store.probeTombstone(imp.sessionLogsDir, generation)
    ) {
      return null;
    }

    if (ctx.listLive(imp.id).length + ctx.countCreating(imp.id) >= deps.limits.impMaxLive) {
      ctx.send({ type: 'cap.refuse', impId: imp.id, at: deps.now() });

      return null;
    }

    ctx.send({ type: 'creation.start', key });

    let log: GenerationLog;

    try {
      log = await store.createLog(ctx.buildOptions(imp, generation), identity);
    } finally {
      ctx.send({ type: 'creation.end', key });
    }

    if (ctx.isForgotten(imp.id, options.life)) {
      log.abandon();

      if (ctx.isDestroyed(imp.id)) {
        store.removeLog(imp.sessionLogsDir, generation);
        store.removeEmptyFolders(imp.sessionLogsDir);
      }

      return null;
    }

    return ctx.setLive({ imp, generation, session, log });
  };

  return (options) => ctx.runFileWork(() => createLiveLog(options));
}
