import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { isGuestExpected } from '../core/claims/is-guest-expected';
import type { Imp } from '../core/write-imp/imp';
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
    readonly isImpBusy: (id: string) => boolean;
    readonly repairImp: (id: string) => Promise<ImpRecord | null>;
    readonly watchdog: Pick<AgentWatchdog, 'observe' | 'forget'>;
  };
  readonly host: Pick<HostResources, 'readCpuTicks'>;
}

type Parts = ReturnType<typeof createParts>;

export function createActivityLoop(
  deps: ActivityLoopDeps,
  parts: Pick<Parts, 'activity'> &
    Partial<Pick<Parts, 'sessions'>> & {
      readonly idleSleep: Pick<NonNullable<Parts['idleSleep']>, 'follow' | 'forget'> | null;
      readonly tableCore: {
        readonly readViewImps: (ids: readonly string[]) => Promise<readonly Imp[]>;
      };
    },
) {
  const activity = parts.activity;

  if (activity === null) {
    return { runCheck: () => Promise.resolve() };
  }

  const imps = deps.imps;

  return activity.createLoop({
    now: deps.now,
    listImps: () => listImps(deps.db),
    isGuestExpected: (imp) => isGuestExpected(imp.claim),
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
        ...(answer.hasSessionList === false && { hasSessionList: false }),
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
      parts.idleSleep?.forget(id);
    },
    followers: [
      {
        name: 'sessions',
        follow: (imp, seen) => parts.sessions?.follow(imp, seen),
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
        follow: async (imp, seen) => {
          // read after the guest answered, so a use that began since the pass started counts
          const [current] = await parts.tableCore.readViewImps([imp.id]);

          if (current?.vmID === imp.vmId) {
            await parts.idleSleep?.follow(current, seen);
          }
        },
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
