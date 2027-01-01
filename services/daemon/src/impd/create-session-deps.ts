import { callerContract } from '@impz/api';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import { toSettledResult } from '@zgeoff/std';
import { readTaggedArtifact } from '../core/files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../core/files/build-sleep-tag';
import { SnapshotMetaSchema, encodeSeenSession } from '../core/life/saved-memory/snapshot-meta';
import { buildRefused } from '../core/tables/refused';
import type { Trx } from '../core/tables/types';
import { createSessionLogStore } from '../drivers/session-logs/create-session-log-store';
import type { ImpQueries } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { getSignalName } from '../platform/process/get-signal-name';
import { startRealTimer } from '../platform/process/start-real-timer';
import { toCallerError } from '../services/access/to-caller-error';
import type { ProgramRuntime } from '../services/programs/types';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import { sendActivity, sendSessionKill } from '../vm/agent-client/send-agent-request';
import type { SessionsDeps } from './create-parts';
import type { SessionsAssembly } from './create-sessions-link';
import { makeDeclaredRefusal } from './make-declared-refusal';
import { openSessionTap } from './open-session-tap';
import type { Programs } from './programs/types';
import { toSessionImp } from './to-session-imp';

interface SessionCore extends Pick<SessionsDeps, 'openTables' | 'transact'> {
  readonly imps: Pick<SessionsDeps, 'writeImp' | 'readImp' | 'followImps'>;
  readonly programRuntime: Pick<ProgramRuntime, 'findPaths'>;
  readonly readLegacyQueries: (trx: Trx) => ImpQueries;
}

interface SessionParts {
  readonly programs: Pick<Programs, 'onSessionOpened'>;
  readonly now: () => number;
}

const LIST_TIMEOUT_MS = 1000;

const SAVED_FORM: SessionsDeps['savedForm'] = {
  format: (sessions) => JSON.stringify(sessions.map((session) => encodeSeenSession(session))),
  parse: (text) => SnapshotMetaSchema.shape.sessions.parse(JSON.parse(text)),
  readLegacy: (meta) => {
    const parsed = SnapshotMetaSchema.safeParse(meta);
    const sessions = parsed.success ? parsed.data.sessions : undefined;

    return sessions !== undefined && sessions.length > 0 ? sessions : undefined;
  },
};

const toKillRefusal = makeDeclaredRefusal(callerContract.sessions.kill['~orpc'].errorMap);

export function createSessionDeps(
  core: SessionCore,
  parts: SessionParts,
  assembly: SessionsAssembly = createClosedAssembly(core),
): SessionsDeps {
  const queue = buildKeyedMutex();
  const logger = getImpdLogger('session');

  return {
    ...core.imps,
    ...assembly,
    openTables: core.openTables,
    transact: core.transact,
    readSleep: async (id, trx) => {
      const artifact = await readTaggedArtifact(core.readLegacyQueries(trx), buildSleepTag(id));

      return artifact?.kind === 'sleep' ? artifact : undefined;
    },
    savedForm: SAVED_FORM,
    now: parts.now,
    log: {
      info: (message, fields) => {
        logger.info(message, fields ?? {});
      },
      warn: (message, fields) => {
        logger.warning(message, fields ?? {});
      },
    },
    inOrder: queue.runExclusive,
    openGuest: async (call, reference) => {
      const opened = await toSettledResult(
        assembly.openGuest(
          { kind: 'resolved', imp: call.imp, reference, by: call.by },
          { countAs: 'exec', mode: 'wake' },
        ),
      );

      if (opened.status === 'rejected') {
        const shown = toCallerError(opened.reason, {
          principal: call.caller.principal,
          nowMs: parts.now(),
        });

        return toKillRefusal(shown);
      }

      const guest = opened.value;

      return {
        vmID: guest.imp.vmId,
        dial: assembly.dialImp({ name: guest.imp.name, vmID: guest.imp.vmId }),
        end: guest.end,
      };
    },
    askSessions: async (dial, signal) => {
      const activity = await sendActivity(dial, LIST_TIMEOUT_MS, signal);

      return activity.hasSessionList === false ? null : activity.sessions;
    },
    endSession: async (dial, name) => {
      try {
        await sendSessionKill(dial, name);

        return null;
      } catch (error) {
        if (isAgentError(error, 'NO_SESSION')) {
          return buildRefused('NOT_FOUND', `session ${name} not found`, { kind: 'session', name });
        }

        if (isAgentError(error, 'AGENT_OUTDATED')) {
          return buildRefused('AGENT_OUTDATED', error.message);
        }

        throw error;
      }
    },
    openTap: openSessionTap,
    getSignalName,
    followOpened: (listener) => {
      parts.programs.onSessionOpened((imp, stream) => {
        listener(toSessionImp(imp), stream);
      });
    },
  };
}

// for an impd that only opens its tables, and runs no guest
function createClosedAssembly(core: Pick<SessionCore, 'programRuntime'>): SessionsAssembly {
  return {
    store: createSessionLogStore('.', core.programRuntime.findPaths),
    limits: {
      generationMaxBytes: 16 * 1024 * 1024,
      impMaxBytes: 64 * 1024 * 1024,
      impMaxLive: 8,
      maxAgeMs: 604_800_000,
    },
    startTimer: startRealTimer,
    withRoom: (_bytes, write) => write(),
    dialImp: () => {
      throw new Error('No guest runtime');
    },
    openGuest: rejectGuest,
    lookAtGuest: rejectGuest,
  };
}

function rejectGuest(): Promise<never> {
  return Promise.reject(new Error('No guest runtime'));
}
