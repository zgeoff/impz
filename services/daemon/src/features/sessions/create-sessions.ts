import type { SessionInfo } from '@impz/agent-protocol';
import type { SessionLogDeleteInputSchema } from '@impz/api/public';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult, toTagged } from '@zgeoff/std';
import type { output } from 'zod';
import type { Call, Handlers, ImpFieldSnapshot } from '../../api/types';
import type { StopHooks } from '../../core/life/stop/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { createLogWork } from './create-log-work';
import { createSessionStore } from './create-session-store';
import { createSessionLogs } from './logs/session-log-service';
import type { SessionLogImp } from './logs/session-log-service';
import { toApiSession } from './to-api-session';
import type { ImpNews, OpenedSession, SeenSession, SessionGuestImp, SessionsDeps } from './types';

type GuestReading =
  | {
      readonly kind: 'answered';
      readonly reading: Readonly<{ sessions: readonly SessionInfo[]; hasSessionList?: false }>;
    }
  | { readonly kind: 'silent' | 'skipped' };

const SWEEP_MS = 60_000;

export function createSessions(deps: SessionsDeps) {
  const store = createSessionStore(deps);
  const files = deps.store;

  const observations = new Map<string, readonly SeenSession[]>();
  const dead = new Set<string>();
  const lifetimes = new Map<ImpID, object>();

  const logError = (id: string, error: unknown): void => {
    deps.log.warn('imp {id}: session logs: {error}', { id, error: getErrorMessage(error) });
  };

  const showSession = (session: SeenSession) => toApiSession(session, deps.getSignalName);
  const logWork = createLogWork(logError);
  const logs = createSessionLogs(deps);

  const record = (vm: string, sessions: readonly SessionInfo[]) => {
    const observedUnixMs = deps.now();
    const seen = sessions.map((session) => ({ ...session, observedUnixMs }));

    if (!dead.has(vm)) {
      observations.set(vm, seen);
    }

    return seen;
  };

  const countSessions = async (imp: ImpFieldSnapshot) => {
    if (imp.state === 'running') {
      return imp.vmID === null ? undefined : observations.get(imp.vmID)?.length;
    }

    if (imp.state === 'sleeping') {
      const count = await store.countSleeping(toTagged<ImpID>(imp.id), imp);

      return isRefused(count) ? undefined : (count ?? undefined);
    }

    return 0;
  };

  const buildLogImp = (imp: SessionGuestImp, folder: string): SessionLogImp => ({
    id: imp.id,
    state: imp.state,
    dial: deps.dialImp(imp),
    sessionLogsDir: files.locateFolder(folder),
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

  const prepareLogImp = (imp: SessionGuestImp, folder: string) => {
    files.prepareFolder(imp.id, folder);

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

  const observe = async (imp: SessionGuestImp, sessions: readonly SessionInfo[]) => {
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

  const watchLogs = (imp: SessionGuestImp, sessions: readonly SessionInfo[]) => {
    logWork.start(imp.id, () => observe(imp, sessions));
  };

  const readObserved = async (call: Call) => {
    const opened = await toSettledResult(deps.lookAtGuest(call.imp));

    if (opened.status === 'rejected' || isRefused(opened.value)) {
      return null;
    }

    const look = opened.value;
    const vm = look.imp.vmID;

    try {
      if (vm === null) {
        return null;
      }

      if (look.dial === null) {
        if (look.isGone) {
          observations.delete(vm);
          dead.add(vm);
        }

        return null;
      }

      const reply = await toSettledResult(deps.askSessions(look.dial, call.signal));

      if (reply.status === 'rejected' || reply.value === null) {
        return null;
      }

      const current = await store.readChecked(call.impID, call.by, (imp) =>
        Promise.resolve(imp.state === 'running' && imp.vmID === vm),
      );

      if (isRefused(current) || !current || dead.has(vm)) {
        return isRefused(current) ? current : null;
      }

      const seen = record(vm, reply.value);

      watchLogs(look.imp, reply.value);

      return seen.map((session) => showSession(session));
    } finally {
      look.end();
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

            return snapshot?.map((session) => showSession(session)) ?? [];
          }

          const seen =
            imp.state === 'running' && imp.vmID !== null ? observations.get(imp.vmID) : undefined;

          return seen?.map((session) => showSession(session)) ?? [];
        });
      },
      kill: async (input, call) => {
        const guest = await deps.openGuest(call, input.name);

        if (isRefused(guest)) {
          return guest;
        }

        try {
          const refused = await deps.endSession(guest.dial, input.session);

          if (refused !== null) {
            return refused;
          }

          const vm = guest.vmID;
          const seen = vm === null ? undefined : observations.get(vm);

          if (vm !== null && seen !== undefined) {
            observations.set(
              vm,
              seen.filter((entry) => entry.name !== input.session),
            );
          }

          return {};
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
          return buildRefused('NOT_FOUND', `session ${input.session} not found`, {
            kind: 'session',
            name: input.session,
          });
        }

        return logs.readLog(imp, input);
      },
      removeLog: removeSessionLogs,
    },
  };

  const hooks: StopHooks = {
    guestForSleep: true,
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

      if (answer.status === 'rejected' || answer.value === null) {
        return null;
      }

      const seen = record(guest.vmId, answer.value);

      if (answer.value.some((session) => session.log === true)) {
        try {
          const folder = await store.openFolder({ id, vmID: guest.vmId }, { forStop: true });

          if (folder !== null && !isRefused(folder)) {
            const identity =
              folder.legacy === 0 ? folder.folder : files.adoptFolder(id, folder.folder);

            if (!folder.claimed && folder.legacy === 0) {
              files.prepareFolder(id, identity);
            }

            const imp = {
              id,
              state: 'running',
              dial,
              sessionLogsDir: files.locateFolder(identity),
            } as const;

            const allowed = folder.claimed
              ? new Set(logs.listLogs(imp).map((entry) => entry.executionGeneration))
              : null;

            const sessions =
              allowed === null
                ? answer.value
                : answer.value.filter((entry) => allowed.has(entry.executionGeneration));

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
                await store.writeSnapshot(trx, imp, seen, guest.vmId);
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
          folder = files.adoptFolder(imp.id, row.folder);

          if (imp.claim === null) {
            await store.finishImport(row, folder);
          }
        } catch (error) {
          logError(imp.id, error);
          continue;
        }
      }

      live.push(buildLogImp(imp, folder));
    }

    await logs.sweep(live, recover);

    const candidates = files.listFolders();

    const rows = await store.listFolders();

    const kept = new Set(rows.map((row) => row.folder));

    files.removeOrphans(candidates, kept);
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

      logWork.start(after.id, ending);
    }
  };

  let unfollow: (() => void) | undefined;

  const follow = (imp: SessionGuestImp, reading: GuestReading): void => {
    if (
      reading.kind === 'answered' &&
      reading.reading.hasSessionList !== false &&
      imp.vmID !== null
    ) {
      record(imp.vmID, reading.reading.sessions);
      watchLogs(imp, reading.reading.sessions);
    } else if (reading.kind !== 'skipped' && imp.vmID !== null) {
      observations.delete(imp.vmID);
    }
  };

  const observeOpened = (imp: SessionGuestImp, stream: OpenedSession): void => {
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
      bootId: output.bootID,
    };

    const lifetime = readLifetime(imp.id);

    const copy = async () => {
      const folder = await store.openFolder(imp);

      if (folder !== null && !isRefused(folder) && lifetime === lifetimes.get(imp.id)) {
        logs.tapNow(prepareLogImp(imp, folder.folder), session);
      }
    };

    logWork.start(imp.id, copy);
  };

  deps.followOpened(observeOpened);

  return {
    name: 'sessions' as const,
    hooks,
    procedures: handlers,
    removeSessionLogs,
    countSessions,
    readLegacySessions: (vm: string | null) => (vm === null ? undefined : observations.get(vm)),
    follow,
    impFields: {
      names: ['sessions'],
      present: async (imp: ImpFieldSnapshot) => {
        const count = await countSessions(imp);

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

      // before the logs stop, so an imp that has just stopped gets its ends now
      await logWork.close();
      await logs.stop();
    },
  };
}
