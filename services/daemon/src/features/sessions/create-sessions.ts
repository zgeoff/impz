import type { Activity, SessionInfo } from '@impz/agent-protocol';
import type { SessionLogDeleteInputSchema } from '@impz/api/public';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection, toSettledResult, toTagged } from '@zgeoff/std';
import type { output } from 'zod';
import type { Call, Handlers, ImpFieldSnapshot } from '../../api/types';
import type { Files } from '../../core/files/types';
import type { StopHooks } from '../../core/life/stop/types';
import { isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { openGuest } from '../../core/uses/open-guest';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import {
  buildAgentOutdatedApiError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { StartTimer } from '../../platform/process/start-timer';
import type { ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import { isAgentError } from '../../vm/agent-client/is-agent-error';
import { toSeenSessions } from '../../vm/agent-client/seen-session';
import type { SeenSession } from '../../vm/agent-client/seen-session';
import type { ProgramRuntime } from '../../vm/guest-channels/types';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import { createSessionFolders } from './create-session-folders';
import { createSessionStore } from './create-session-store';
import type { SessionStoreDeps } from './create-session-store';
import { createSessionLogs } from './logs/session-log-service';
import type { SessionLogDeps, SessionLogImp, SessionLogLimits } from './logs/session-log-service';
import { toApiSession } from './to-api-session';

interface ImpNews {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

interface GuestUse {
  readonly countAs: 'exec' | null;
  readonly mode: 'now' | 'wake';
}

type GuestReading =
  | { readonly kind: 'answered'; readonly reading: { readonly sessions: readonly SessionInfo[] } }
  | { readonly kind: 'silent' | 'skipped' };

export interface SessionsDeps extends SessionStoreDeps {
  readonly runtime: {
    readonly findPaths: ProgramRuntime['findPaths'];
    readonly dial: (imp: Pick<ImpRecord, 'name' | 'vmId'>) => ReturnType<ProgramRuntime['dial']>;
    readonly openGuest: (
      target: ImpTarget,
      options: GuestUse,
    ) => ReturnType<typeof openGuest<ImpRecord>>;
  };
  readonly followImps: (which: 'all', listener: (change: ImpNews) => void) => () => void;
  readonly readLegacySnapshot: (id: ImpID) => Promise<readonly SeenSession[] | undefined>;
  readonly withRoom: Files['withRoom'];
  readonly dataDir: string;
  readonly limits: SessionLogLimits;
  readonly now: () => number;
  readonly startTimer?: StartTimer;
  readonly openTap?: NonNullable<SessionLogDeps['openTap']>;
  readonly createLog?: NonNullable<SessionLogDeps['createLog']>;
  readonly askSessions: (dial: AgentDial, signal?: AbortSignal) => Promise<Activity>;
  readonly endSession: (dial: AgentDial, name: string) => Promise<void>;
  readonly checkExec: (reference: string) => NonNullable<ImpTarget['checkHeld']>;
}

const SWEEP_MS = 60_000;

export function createSessions(deps: SessionsDeps) {
  const store = createSessionStore(deps);
  const folders = createSessionFolders(deps.dataDir);

  const observations = new Map<string, readonly SeenSession[]>();
  const dead = new Set<string>();
  const lifetimes = new Map<ImpID, object>();

  const logs = createSessionLogs({
    limits: deps.limits,
    now: deps.now,
    requireRoom: () => Promise.resolve(),
    ...(deps.startTimer === undefined ? {} : { startTimer: deps.startTimer }),
    ...(deps.openTap === undefined ? {} : { openTap: deps.openTap }),
    ...(deps.createLog === undefined ? {} : { createLog: deps.createLog }),
    withRoom: async (bytes, work) => {
      const result = await deps.withRoom(bytes, work);

      if (isRefused(result)) {
        throw new ImpdError(result.code, { message: result.message });
      }
    },
  });

  const record = (vm: string, sessions: readonly SessionInfo[]) => {
    const seen = toSeenSessions(sessions, new Date(deps.now()));

    if (!dead.has(vm)) {
      observations.set(vm, seen);
    }

    return seen;
  };

  const countSessions = async (imp: Pick<ImpRecord, 'id' | 'state' | 'vmId' | 'wakeCount'>) => {
    if (imp.state === 'running') {
      return imp.vmId === null ? undefined : observations.get(imp.vmId)?.length;
    }

    if (imp.state === 'sleeping') {
      const count = await store.countSleeping(toTagged<ImpID>(imp.id), imp.wakeCount);

      return isRefused(count) ? undefined : (count ?? undefined);
    }

    return 0;
  };

  const buildLogImp = (
    imp: Pick<Imp, 'id' | 'name' | 'state' | 'vmID'>,
    folder: string,
  ): SessionLogImp => ({
    id: imp.id,
    state: imp.state,
    dial: deps.runtime.dial({ name: imp.name, vmId: imp.vmID }),
    sessionLogsDir: folders.locateFolder(folder),
    checkEnd: async () => {
      const current = await store.readFolderImp(imp.id, folder);

      return (
        current !== null &&
        !isRefused(current) &&
        current.state !== 'running' &&
        current.state !== 'sleeping'
      );
    },
  });

  const prepareLogImp = (imp: Parameters<typeof buildLogImp>[0], folder: string) => {
    folders.prepareFolder(deps.runtime.findPaths(imp.id).directory, folder);

    return buildLogImp(imp, folder);
  };

  const readLifetime = (id: ImpID) => {
    const existing = lifetimes.get(id);

    if (existing !== undefined) {
      return existing;
    }

    const lifetime = {};

    lifetimes.set(id, lifetime);

    return lifetime;
  };

  const observe = async (
    imp: Pick<Imp, 'id' | 'name' | 'state' | 'vmID'>,
    sessions: readonly SessionInfo[],
  ) => {
    const lifetime = readLifetime(imp.id);

    if (!sessions.some((entry) => entry.log === true)) {
      const folder = await store.readLiveFolder(imp);

      if (
        !isRefused(folder) &&
        folder?.legacy === 0 &&
        lifetime === lifetimes.get(imp.id) &&
        imp.vmID !== null &&
        !dead.has(imp.vmID)
      ) {
        logs.observe(buildLogImp(imp, folder.folder), sessions);
      }

      return;
    }

    const folder = await store.openFolder(imp);

    if (
      folder !== null &&
      !isRefused(folder) &&
      lifetime === lifetimes.get(imp.id) &&
      imp.vmID !== null &&
      !dead.has(imp.vmID)
    ) {
      logs.observe(prepareLogImp(imp, folder.folder), sessions);
    }
  };

  const watchLogs = (imp: ImpRecord, sessions: readonly SessionInfo[]) => {
    runLogWork(imp.id, () =>
      observe({ ...imp, id: toTagged<ImpID>(imp.id), vmID: imp.vmId }, sessions),
    );
  };

  const readObserved = async (call: Call) => {
    const target = { kind: 'resolved', imp: call.imp } as const;

    const opened = await toSettledResult(
      deps.runtime.openGuest(target, { countAs: null, mode: 'now' }),
    );

    if (opened.status === 'rejected') {
      return null;
    }

    const guest = opened.value;
    const vm = guest.imp.vmId;

    try {
      if (vm === null) {
        return null;
      }

      if (!guest.available) {
        if (guest.isGone) {
          observations.delete(vm);
          dead.add(vm);
        }

        return null;
      }

      const reply = await toSettledResult(
        deps.askSessions(deps.runtime.dial(guest.imp), call.signal),
      );

      if (reply.status === 'rejected') {
        return null;
      }

      const current = await store.readChecked(call.impID, call.by, (imp) =>
        Promise.resolve(imp.state === 'running' && imp.vmID === vm),
      );

      if (isRefused(current) || !current || dead.has(vm)) {
        return isRefused(current) ? current : null;
      }

      const seen = record(vm, reply.value.sessions);

      watchLogs(guest.imp, reply.value.sessions);

      return seen.map((session) => toApiSession(session));
    } finally {
      guest.end();
    }
  };

  const checkedFolder = (call: Pick<Call, 'impID' | 'by'>) =>
    store.readChecked(call.impID, call.by, async (imp, trx) => {
      const folder = await store.readFolder(imp.id, trx);

      return folder === undefined ? null : buildLogImp(imp, folder.folder);
    });

  const removeSessionLogs = async (
    input: output<typeof SessionLogDeleteInputSchema>,
    call: Pick<Call, 'impID' | 'by'>,
  ) => {
    const imp = await checkedFolder(call);

    return isRefused(imp) ? imp : { deleted: imp === null ? 0 : logs.removeLogs(imp, input) };
  };

  const handlers: Handlers<'sessions'> = {
    sessions: {
      list: async (_input, call) => {
        const check = await store.readChecked(call.impID, call.by, () => Promise.resolve(null));

        if (isRefused(check)) {
          return check;
        }

        const observed = await readObserved(call);

        if (observed !== null) {
          return observed;
        }

        return store.readChecked(call.impID, call.by, async (imp, trx) => {
          if (imp.state === 'sleeping') {
            const snapshot = await store.readSnapshot(imp, trx);

            return snapshot?.map((session) => toApiSession(session)) ?? [];
          }

          const seen =
            imp.state === 'running' && imp.vmID !== null ? observations.get(imp.vmID) : undefined;

          return seen?.map((session) => toApiSession(session)) ?? [];
        });
      },
      kill: async (input, call) => {
        const check = await store.readChecked(call.impID, call.by, () => Promise.resolve(null));

        if (isRefused(check)) {
          return check;
        }

        const guest = await deps.runtime.openGuest(
          {
            kind: 'resolved',
            imp: call.imp,
            caller: call.caller.principal,
            checkHeld: deps.checkExec(input.name),
          },
          { countAs: 'exec', mode: 'wake' },
        );

        try {
          await deps.endSession(deps.runtime.dial(guest.imp), input.session);

          const vm = guest.imp.vmId;
          const seen = vm === null ? undefined : observations.get(vm);

          if (vm !== null && seen !== undefined) {
            observations.set(
              vm,
              seen.filter((entry) => entry.name !== input.session),
            );
          }

          return {};
        } catch (error) {
          if (isAgentError(error, 'NO_SESSION')) {
            throw buildNotFoundError('session', input.session);
          }

          if (isAgentError(error, 'AGENT_OUTDATED')) {
            throw buildAgentOutdatedApiError(error.message);
          }

          throw error;
        } finally {
          guest.end();
        }
      },
      logs: async (input, call) => {
        const imp = await checkedFolder(call);

        if (isRefused(imp)) {
          return imp;
        }

        return imp === null ? [] : logs.listLogs(imp, input.session);
      },
      readLog: async (input, call) => {
        const imp = await checkedFolder(call);

        if (isRefused(imp)) {
          return imp;
        }

        if (imp === null) {
          throw buildNotFoundError('session', input.session);
        }

        return logs.readLog(imp, input);
      },
      removeLog: removeSessionLogs,
    },
  };

  const hooks: StopHooks = {
    beforeStop: async (target, stop, signal) => {
      if (stop.to === 'gone') {
        await logs.waitForCloses(target.id);

        return null;
      }

      const guest = stop.guest;

      if (guest === null || guest === undefined) {
        return null;
      }

      const id = toTagged<ImpID>(target.id);
      const dial = { connect: guest.dial };

      const answer = await toSettledResult(deps.askSessions(dial, signal));

      if (answer.status === 'rejected') {
        return null;
      }

      const seen = record(guest.vmId, answer.value.sessions);

      if (answer.value.sessions.some((session) => session.log === true)) {
        try {
          const folder = await store.openFolder({ id, vmID: guest.vmId }, { forStop: true });

          if (folder !== null && !isRefused(folder)) {
            const identity =
              folder.legacy === 0
                ? folder.folder
                : folders.adopt(deps.runtime.findPaths(id).sessionLogsDir, folder.folder);

            if (!folder.claimed && folder.legacy === 0) {
              folders.prepareFolder(deps.runtime.findPaths(id).directory, identity);
            }

            const imp = {
              id,
              state: 'running',
              dial,
              sessionLogsDir: folders.locateFolder(identity),
            } as const;

            const allowed = folder.claimed
              ? new Set(logs.listLogs(imp).map((entry) => entry.executionGeneration))
              : null;

            const sessions =
              allowed === null
                ? answer.value.sessions
                : answer.value.sessions.filter((entry) => allowed.has(entry.executionGeneration));

            await logs.catchUp(imp, sessions, signal);
          }
        } catch (error) {
          logError(id, error);
        }
      }

      return stop.to === 'sleeping'
        ? async (joined) => {
            if (joined === undefined) {
              return;
            }

            await deps.transact(async (trx) => {
              const imp = await deps.writeImp(trx, { id, by: 'impd' }, {});

              if (!isRefused(imp) && imp.state === 'sleeping') {
                await store.writeSnapshot(trx, imp, seen);
              }
            }, joined);
          }
        : null;
    },
  };

  const readLogs = async (recover: boolean) => {
    const stored = await store.listFolders();

    const live: SessionLogImp[] = [];

    for (const row of stored) {
      const imp = await store.readFolderImp(row.impID, row.folder);

      if (imp === null || isRefused(imp)) {
        continue;
      }

      let folder = row.folder;

      if (row.legacy === 1) {
        try {
          folder = folders.adopt(deps.runtime.findPaths(imp.id).sessionLogsDir, row.folder);

          if (imp.claim === null) {
            const sessions =
              imp.state === 'sleeping' ? await deps.readLegacySnapshot(imp.id) : undefined;

            await store.finishImport(row, folder, sessions);
          }
        } catch (error) {
          logError(imp.id, error);
          continue;
        }
      }

      live.push(buildLogImp(imp, folder));
    }

    await logs.sweep(live, recover);

    const candidates = folders.listFolders();

    const rows = await store.listFolders();

    const kept = new Set(rows.map((row) => row.folder));

    folders.removeOrphans(candidates, kept);
  };

  const onChange = (change: ImpNews): void => {
    const before = change.before;
    const after = change.after;

    if (before !== null && before.vmID !== null && before.vmID !== after?.vmID) {
      observations.delete(before.vmID);
      dead.delete(before.vmID);
    }

    if (after === null && before !== null) {
      lifetimes.delete(before.id);
      logs.forgetImp(before.id);
    } else if (before === null && after !== null) {
      logs.admitImp(after.id);
    } else if (
      before !== null &&
      (before.state === 'running' || before.state === 'sleeping') &&
      after !== null &&
      after.state !== 'running' &&
      after.state !== 'sleeping'
    ) {
      const lifetime = readLifetime(after.id);

      const ending = async () => {
        const row = await store.readFolder(after.id);

        if (row !== undefined && lifetime === lifetimes.get(after.id)) {
          await logs.endImp(buildLogImp(after, row.folder));
        }
      };

      runLogWork(after.id, ending);
    }
  };

  let unfollow: (() => void) | undefined;

  const follow = (imp: ImpRecord, reading: GuestReading): void => {
    if (reading.kind === 'answered' && imp.vmId !== null) {
      record(imp.vmId, reading.reading.sessions);
      watchLogs(imp, reading.reading.sessions);
    } else if (reading.kind === 'silent' && imp.vmId !== null) {
      observations.delete(imp.vmId);
    }
  };

  return {
    name: 'sessions' as const,
    hooks,
    procedures: handlers,
    removeSessionLogs,
    countSessions,
    readLegacySessions: (vm: string | null) => (vm === null ? undefined : observations.get(vm)),
    follow,
    observeOpened: (imp: ImpRecord, stream: ConnectedExecStream): void => {
      const output = stream.output;

      if (
        stream.session === null ||
        output?.continuity !== 'offsets' ||
        output.log?.enabled !== true
      ) {
        return;
      }

      const session = {
        name: stream.session,
        executionGeneration: output.executionGeneration,
        bootId: output.bootId,
      };

      const id = toTagged<ImpID>(imp.id);
      const lifetime = readLifetime(id);

      const copy = async () => {
        const folder = await store.openFolder({ id, vmID: imp.vmId });

        if (folder !== null && !isRefused(folder) && lifetime === lifetimes.get(id)) {
          logs.tapNow(prepareLogImp({ ...imp, id, vmID: imp.vmId }, folder.folder), session);
        }
      };

      runLogWork(id, copy);
    },
    impFields: {
      names: ['sessions'],
      present: async (imp: ImpFieldSnapshot) => {
        const count = await countSessions({
          id: imp.id,
          state: imp.state,
          vmId: imp.vmID,
          wakeCount: imp.wakeCount,
        });

        return count === undefined ? {} : { sessions: count };
      },
    },
    afterImps: async () => {
      unfollow = deps.followImps('all', onChange);

      await readLogs(true);
    },
    loops: [{ name: 'logs', everyMs: SWEEP_MS, run: () => readLogs(false) }],
    close: async () => {
      unfollow?.();

      await logs.stop();
    },
  };
}

function runLogWork(id: string, work: () => Promise<void>): void {
  const run = async () => {
    try {
      await work();
    } catch (error) {
      logError(id, error);
    }
  };

  ignoreRejection(run(), 'session log work reports its failure');
}

function logError(id: string, error: unknown): void {
  getImpdLogger('session').warning('imp {id}: session logs: {error}', {
    id,
    error: getErrorMessage(error),
  });
}
