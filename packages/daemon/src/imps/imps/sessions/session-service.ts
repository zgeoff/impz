import type { Session, SessionLog, SessionLogRead } from '@impz/api';
import { updateImpActivity } from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpTarget } from '../../../platform/db/read-imp-by-target';
import { requireLiveCaller } from '../../../platform/db/require-live-caller';
import type { LiveGuard } from '../../../platform/db/types';
import {
  buildAgentOutdatedApiError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { isAgentError } from '../../../vm/agent-client/is-agent-error';
import { toSeenSessions } from '../../../vm/agent-client/seen-session';
import { sendActivity, sendSessionKill } from '../../../vm/agent-client/send-agent-request';
import { dialImpAgent } from '../dial-imp-agent';
import type { ImpClock, ImpDisk, ImpGuest, ImpHost, ImpVms } from '../imp-context';
import type { ImpLock } from '../imp-lock';
import type { ImpRuntime } from '../imp-runtime';
import { findSessionLogImp } from '../session-logs/find-session-log-imp';
import type { SessionLogReadRequest } from '../session-logs/read-session-log-range';
import type { SessionLogTarget } from '../session-logs/session-log-service';
import { readSeenSessions } from './count-sessions';
import { toApiSession } from './to-api-session';

export interface SessionService {
  readonly listSessions: (target: ImpTarget) => Promise<Session[]>;
  readonly killSession: (target: ImpTarget, session: string) => Promise<void>;
  readonly listSessionLogs: (target: ImpTarget, session?: string) => Promise<SessionLog[]>;
  readonly readSessionLog: (
    target: ImpTarget,
    request: Readonly<SessionLogReadRequest>,
  ) => Promise<SessionLogRead>;
  readonly removeSessionLogs: (
    target: ImpTarget,
    logs: Readonly<SessionLogTarget>,
    guard?: LiveGuard,
  ) => Promise<number>;
}

interface SessionServiceParts {
  readonly context: ImpHost &
    ImpVms &
    ImpGuest &
    Pick<ImpClock, 'now'> &
    Pick<ImpDisk, 'sleepMemory'>;
  readonly lock: Pick<ImpLock, 'findImp'>;
  readonly requireRunning: ImpRuntime['requireRunning'];
}

export function createSessionService(parts: SessionServiceParts): SessionService {
  const context = parts.context;

  const readSessions = async (imp: ImpRecord) => {
    if (imp.state === 'running') {
      try {
        const activity = await sendActivity(dialImpAgent(context.vms, imp));

        const seen = toSeenSessions(activity.sessions, new Date());

        context.sessions.record(imp.id, seen);
        context.sessionLogs.observe(findSessionLogImp(context, imp), activity.sessions);

        return seen;
      } catch {
        // A busy or wedged agent falls back to the sessions impd saw last.
      }
    }

    const seen = await readSeenSessions(context, imp);

    return seen ?? [];
  };

  const readLogImp = async (target: ImpTarget) => {
    const imp = await parts.lock.findImp(target);

    return findSessionLogImp(context, imp);
  };

  return {
    listSessionLogs: async (target, session) => {
      const imp = await readLogImp(target);

      return context.sessionLogs.listLogs(imp, session);
    },
    readSessionLog: async (target, request) => {
      const imp = await readLogImp(target);

      return context.sessionLogs.readLog(imp, request);
    },
    removeSessionLogs: async (target, logs, guard) => {
      const imp = await readLogImp(target);

      await guard?.();

      return context.sessionLogs.removeLogs(imp, logs);
    },

    listSessions: async (target) => {
      const imp = await parts.lock.findImp(target);
      const sessions = await readSessions(imp);

      return sessions.map((session) => toApiSession(session));
    },

    killSession: async (target, session) => {
      const opened = { release: () => {} };

      try {
        const running = await parts.requireRunning(target, (found) => {
          opened.release = context.tracker.open(found.id, 'exec');
        });

        const imp = running.imp;

        await updateImpActivity(context.db, imp.id, new Date());

        // the activity write awaits after the check that found the imp running
        await requireLiveCaller(context.db, target.caller, context.now());

        await sendSessionKill(dialImpAgent(context.vms, imp), session).catch((error: unknown) => {
          if (isAgentError(error, 'NO_SESSION')) {
            throw buildNotFoundError('session', session);
          }

          if (isAgentError(error, 'AGENT_OUTDATED')) {
            throw buildAgentOutdatedApiError(error.message);
          }

          throw error;
        });

        const seen = context.sessions.read(imp.id);

        if (seen !== undefined) {
          context.sessions.record(
            imp.id,
            seen.filter((entry) => entry.name !== session),
          );
        }
      } finally {
        opened.release();
      }
    },
  };
}
