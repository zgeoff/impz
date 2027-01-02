import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { isGuestExpected } from '../core/claims/is-guest-expected';
import { RefusalError } from '../core/errors/refusal-error';
import { isRefused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import type { OpenImpGuest } from '../core/uses/create-guest-opener';
import type { Imp } from '../core/write-imp/imp';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { requireWithin } from '../platform/process/require-within';
import { sendActivity, sendPing } from '../vm/agent-client/send-agent-request';
import type { createParts } from './create-parts';

interface ActivityLoopDeps {
  readonly now: () => number;
  readonly imps: {
    readonly openGuest: OpenImpGuest;
    readonly observeGuest: (id: string) => {
      readonly isFree: () => boolean;
      readonly findRepair: () => Promise<void> | null;
      readonly end: () => void;
    };
    readonly isImpBusy: (id: string) => boolean;
    readonly repairImp: (id: string) => Promise<unknown>;
    readonly readCPUMs: (vmID: string) => Promise<number | null>;
  };
}

type Parts = ReturnType<typeof createParts>;

export function createActivityLoop(
  deps: ActivityLoopDeps,
  parts: Pick<Parts, 'activity'> &
    Partial<Pick<Parts, 'sessions'>> & {
      readonly idleSleep: Pick<NonNullable<Parts['idleSleep']>, 'follow' | 'forget'> | null;
      readonly watchdog: Pick<NonNullable<Parts['watchdog']>, 'follow' | 'forget'> | null;
      readonly tableCore: {
        readonly imps: {
          readonly listImps: (which: 'all') => Promise<readonly Imp[]>;
          readonly readImp: (id: ImpID) => Promise<Imp | null>;
        };
      };
    },
) {
  const activity = parts.activity;

  if (activity === null) {
    return { runCheck: () => Promise.resolve() };
  }

  const imps = deps.imps;
  const rows = parts.tableCore.imps;

  return activity.createLoop({
    now: deps.now,
    listImps: () => rows.listImps('all'),
    readImp: rows.readImp,
    isGuestExpected,
    isBusy: imps.isImpBusy,
    observe: imps.observeGuest,
    waitForRepair: (repair, remainingMs) =>
      requireWithin(repair, remainingMs, () => new Error('guest activity deadline expired')),
    openGuest: async (imp) => {
      const ask = { id: imp.id, by: 'impd', reference: formatImpRef(imp) } as const;

      const guest = await imps.openGuest(ask, { countAs: null, mode: 'now' });

      // the loop logs why it could not look
      if (isRefused(guest)) {
        throw new RefusalError(guest);
      }

      const vmID = guest.imp.state === 'running' ? guest.imp.vmID : null;

      return guest.available
        ? { vmID, dial: guest.dial, isGone: false }
        : { vmID, dial: null, isGone: guest.isGone };
    },
    repairImp: async (id) => {
      await imps.repairImp(id);

      return rows.readImp(id);
    },
    readCPUMs: imps.readCPUMs,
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
      parts.watchdog?.forget(id);
      parts.idleSleep?.forget(id);
    },
    followers: [
      { name: 'sessions', follow: (imp, seen) => parts.sessions?.follow(imp, seen) },
      { name: 'watchdog', follow: (imp, seen) => parts.watchdog?.follow(imp, seen) },
      { name: 'idle-sleep', follow: (imp, seen) => parts.idleSleep?.follow(imp, seen) },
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
