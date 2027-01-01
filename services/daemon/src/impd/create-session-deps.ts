import { callerContract, formatImpRef } from '@impz/api';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import { toSettledResult, toTagged } from '@zgeoff/std';
import type { AgentDial } from '../core/drivers/vm/types';
import { readTaggedArtifact } from '../core/files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../core/files/build-sleep-tag';
import { SnapshotMetaSchema, encodeSeenSession } from '../core/life/saved-memory/snapshot-meta';
import type { ImpRecord } from '../core/rows/list-imps';
import { buildRefused } from '../core/tables/refused';
import type { ImpID, Trx } from '../core/tables/types';
import { createSessionLogStore } from '../drivers/session-logs/create-session-log-store';
import type { ImpQueries } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { getSignalName } from '../platform/process/get-signal-name';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import { sendActivity, sendSessionKill } from '../vm/agent-client/send-agent-request';
import type { SessionsDeps } from './create-parts';
import { makeDeclaredRefusal } from './make-declared-refusal';
import { openSessionTap } from './open-session-tap';
import type { Programs } from './programs/types';
import { toCallerError } from './to-caller-error';
import type { GuestRuntime } from './types';

interface SessionCore extends Pick<SessionsDeps, 'openTables' | 'transact'> {
  readonly imps: Pick<SessionsDeps, 'writeImp' | 'readImp' | 'followImps'>;
  readonly programRuntime: GuestRuntime;
  readonly readLegacyQueries: (trx: Trx) => ImpQueries;
}

interface SessionParts extends Pick<SessionsDeps, 'limits' | 'startTimer' | 'withRoom' | 'now'> {
  readonly programs: Pick<Programs, 'onSessionOpened'>;
  readonly dataDir: string;
  readonly createLog: SessionsDeps['store']['createLog'] | undefined;
  readonly dialImp: (imp: Pick<ImpRecord, 'name' | 'vmId'>) => AgentDial;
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

export function createSessionDeps(core: SessionCore, parts: SessionParts): SessionsDeps {
  const queue = buildKeyedMutex();
  const logger = getImpdLogger('session');
  const runtime = core.programRuntime;
  const store = createSessionLogStore(parts.dataDir, runtime.findPaths);

  return {
    ...core.imps,
    store: { ...store, createLog: parts.createLog ?? store.createLog },
    limits: parts.limits,
    startTimer: parts.startTimer,
    withRoom: parts.withRoom,
    dialImp: (imp) => parts.dialImp({ name: imp.name, vmId: imp.vmID }),
    lookAtGuest: async (imp) => {
      const guest = await runtime.openGuest(
        { id: imp.id, by: 'impd', reference: formatImpRef(imp) },
        { countAs: null, mode: 'now' },
      );

      const seen = guest.imp;

      return {
        imp: {
          id: toTagged<ImpID>(seen.id),
          name: seen.name,
          state: seen.state,
          vmID: seen.vmId,
        },
        dial: guest.available ? guest.dial : null,
        isGone: !guest.available && guest.isGone,
        end: guest.end,
      };
    },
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
        runtime.openGuest(
          { id: call.imp.id, by: call.by, reference },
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
        dial: guest.dial,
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
    followOpened: parts.programs.onSessionOpened,
  };
}
