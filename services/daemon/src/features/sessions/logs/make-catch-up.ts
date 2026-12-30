import type { SessionInfo } from '@impz/agent-protocol';
import { isAgentLogIdentity } from '../../../vm/agent-client/is-agent-log-identity';
import { buildLogKey } from './build-log-key';
import type { SessionLogState } from './create-session-log-state';
import { getGenerationBounds, readGenerationMeta } from './generation-log';
import { getGenerationDir, probeTombstone } from './read-session-log-range';
import type { SessionLogImp, SessionLogService } from './session-log-service';

const CATCH_UP_MS = 1500;

export function makeCatchUp(
  state: SessionLogState,
  progress: EventTarget,
  observe: SessionLogService['observe'],
): SessionLogService['catchUp'] {
  const probeProgress = (imp: SessionLogImp, session: SessionInfo): boolean => {
    const generation = session.executionGeneration;
    const key = buildLogKey(imp.id, generation);
    const meta = state.findLive(key)?.log.readMeta();

    if (meta !== undefined) {
      return meta.stopped !== undefined || getGenerationBounds(meta).logEnd >= session.end;
    }

    return (
      probeTombstone(imp.sessionLogsDir, generation) ||
      (!state.isTapped(key) &&
        readGenerationMeta(getGenerationDir(imp.sessionLogsDir, generation))?.state === 'ended')
    );
  };

  return async (imp, sessions, signal) => {
    const logged = sessions.filter(
      (session) =>
        session.log === true &&
        isAgentLogIdentity({
          generation: session.executionGeneration,
          session: session.name,
          bootId: session.bootId,
        }),
    );

    if (logged.length === 0 || signal.aborted) {
      return;
    }

    const deadline = AbortSignal.any([signal, AbortSignal.timeout(CATCH_UP_MS)]);
    const life = state.readLife(imp.id);
    const reached = Promise.withResolvers<void>();
    const elapsed = Promise.withResolvers<void>();

    const stop = () => {
      reached.resolve();
    };

    const expire = () => {
      stop();

      elapsed.resolve();
    };

    const check = () => {
      if (
        state.isForgotten(imp.id, life) ||
        logged.every((session) => probeProgress(imp, session))
      ) {
        stop();
      }
    };

    deadline.addEventListener('abort', expire, { once: true });
    progress.addEventListener('progress', check);

    const flush = async () => {
      for (const entry of state.listLive(imp.id)) {
        if (deadline.aborted || state.isForgotten(imp.id, life)) {
          return;
        }

        await entry.log.commit();
      }
    };

    try {
      observe(imp, sessions);
      check();

      await reached.promise;

      await Promise.race([flush(), elapsed.promise]);
    } finally {
      deadline.removeEventListener('abort', expire);
      progress.removeEventListener('progress', check);
    }
  };
}
