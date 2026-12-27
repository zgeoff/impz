import type { Activity } from '@impz/agent-protocol';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { ImpRecord } from '../platform/db/list-imps';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { requireWithin } from '../platform/process/require-within';
import { sendActivity, sendPing } from '../vm/agent-client/send-agent-request';
import type { HostResources } from '../vm/host/host-resources';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import { buildFirecrackerHandle } from '../vm/imps-contract/vm-handle';
import type { AgentWatchdog } from '../vm/watchdog/agent-watchdog';
import type { createParts } from './create-parts';

interface ActivityLoopDeps {
  readonly now: () => number;
  readonly db: ImpDatabase;
  readonly imps: {
    readonly readAgent: (target: ImpTarget) => Promise<{
      readonly imp: ImpRecord;
      readonly dial: AgentDial | null;
      readonly isGone?: boolean;
    }>;
    readonly observeGuest: (id: string) => {
      readonly isFree: () => boolean;
      readonly findRepair: () => Promise<void> | null;
      readonly end: () => void;
    };
    readonly recordSessions: (imp: ImpRecord, sessions: Readonly<Activity['sessions']>) => void;
    readonly isImpBusy: (id: string) => boolean;
    readonly repairImp: (id: string) => Promise<ImpRecord | null>;
    readonly watchdog: Pick<AgentWatchdog, 'observe' | 'forget'>;
  };
  readonly host: Pick<HostResources, 'readCpuTicks'>;
  readonly idle: {
    readonly follow: (
      imp: ImpRecord,
      cpuMs: number | null,
      tcpConnections: number | null,
      atMs: number,
    ) => Promise<void>;
    readonly forget: (id: string) => void;
  };
}

export function createActivityLoop(
  deps: ActivityLoopDeps,
  activity: ReturnType<typeof createParts>['activity'],
) {
  if (activity === null) {
    return { runCheck: () => Promise.resolve() };
  }

  const idle = deps.idle;
  const imps = deps.imps;

  return activity.createLoop({
    now: deps.now,
    listImps: () => listImps(deps.db),
    isBusy: imps.isImpBusy,
    observe: imps.observeGuest,
    waitForRepair: (repair, remainingMs) =>
      requireWithin(repair, remainingMs, () => new Error('guest activity deadline expired')),
    openGuest: (imp) => imps.readAgent({ kind: 'resolved', imp }),
    readCurrent: (id) => readImpById(deps.db, id),
    repairImp: imps.repairImp,
    readCpuMs: async (imp) => {
      const handle = imp.vmId === null ? null : buildFirecrackerHandle(imp.vmId);
      const ticks = handle === null ? null : await deps.host.readCpuTicks(handle);

      // Linux counts CPU time in hundredths of a second in /proc/<pid>/stat.
      return ticks === null ? null : ticks * 10;
    },
    ask: async (dial, deadlineMs) => {
      const remainingMs = () => Math.max(0, deadlineMs - deps.now());

      const [activityResult, ping] = await Promise.all([
        toSettledResult(sendActivity(dial, remainingMs)),
        toSettledResult(sendPing(dial, remainingMs)),
      ]);

      if (activityResult.status === 'rejected') {
        return null;
      }

      const answer = activityResult.value;
      const inner = ping.status === 'fulfilled' ? ping.value.inner : undefined;

      return {
        tcpConnections: answer.tcpEstablished,
        sessions: answer.sessions,
        inner:
          inner === undefined
            ? null
            : {
                up: inner.up,
                restarts: inner.restarts,
                ...(inner.lastError !== undefined && { lastError: inner.lastError }),
              },
      };
    },
    forget: (id) => {
      imps.watchdog.forget(id);
      idle.forget(id);
    },
    followers: [
      {
        name: 'sessions',
        follow: (imp, seen) => {
          match(seen)
            .with({ kind: 'answered' }, (answer) => {
              imps.recordSessions(imp, answer.reading.sessions);
            })
            .with({ kind: 'silent' }, { kind: 'skipped' }, () => {})
            .exhaustive();
        },
      },
      {
        name: 'watchdog',
        follow: (imp, seen) => {
          match(seen)
            .with({ kind: 'answered' }, () => {
              imps.watchdog.observe(imp, true);
            })
            .with({ kind: 'silent' }, () => {
              imps.watchdog.observe(imp, false);
            })
            .with({ kind: 'skipped' }, () => {
              imps.watchdog.forget(imp.id);
            })
            .exhaustive();
        },
      },
      {
        name: 'idle-sleep',
        follow: (imp, seen) =>
          match(seen)
            .with({ kind: 'answered' }, (answer) =>
              idle.follow(imp, answer.cpuMs, answer.reading.tcpConnections, answer.atMs),
            )
            .with({ kind: 'silent' }, (answer) => idle.follow(imp, answer.cpuMs, null, answer.atMs))
            .with({ kind: 'skipped' }, () => {})
            .exhaustive(),
      },
    ],
    logError: (id, follower, error) => {
      getImpdLogger('imps')
        .with({ imp: id })
        .warning('{source} failed: {error}', {
          source: follower ?? 'guest-activity',
          error: getErrorMessage(error),
        });
    },
  });
}
