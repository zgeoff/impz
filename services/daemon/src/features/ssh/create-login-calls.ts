import { formatImpRef } from '@impz/api';
import { isRecord, toSettledResult } from '@zgeoff/std';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { Ask } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';
import type { Login, LoginCalls, LoginDeps, OpenFailure } from './types';

export function isOpenFailure(value: unknown): value is OpenFailure {
  return isRecord(value) && value['kind'] === 'failed';
}

export function createLoginCalls(deps: LoginDeps, login: Login, ended: AbortSignal): LoginCalls {
  const caller = login.caller;
  const imp = login.imp;
  const id = imp.id;
  const name = formatImpRef(imp);
  const by = deps.access.checkImp(caller, { scope: 'exec' });
  const ask: Ask = { id, by, signal: ended };

  const settle = async <T>(work: () => Promise<T | Refused>): Promise<T | OpenFailure> => {
    const settled = await toSettledResult(Promise.try(work));

    if (settled.status === 'rejected') {
      return {
        kind: 'failed',
        code: 'INTERNAL_SERVER_ERROR',
        reason: deps.channels.formatFailure(settled.reason),
      };
    }

    const value = settled.value;

    return isRefused(value) ? toOpenFailure(value, name) : value;
  };

  // The core answers for a parked or a claimed imp before it runs the check of an open. So the
  // check runs here first, or that answer would tell of an imp that the login no longer sees.
  const runCheck = async (): Promise<Refused | null> => {
    ended.throwIfAborted();

    const refused = await deps.checkStoredImp(id, by);

    ended.throwIfAborted();

    return refused;
  };

  const settleChecked = <T>(open: () => Promise<T | Refused>): Promise<T | OpenFailure> =>
    settle(async () => {
      const refused = await runCheck();

      return refused ?? open();
    });

  const state: { guest: ReturnType<LoginCalls['waitForGuest']> | null } = { guest: null };

  const wake = async () => {
    const guest = await settleChecked(() => deps.openGuest(caller, ask, { countAs: 'ssh' }));

    if (isOpenFailure(guest)) {
      // only the channels that wait already get this answer, and a later one asks the core again
      state.guest = null;

      deps.log.warn('could not wake: {error}', { imp: name, error: guest.reason });
    } else if (guest.wokeMs !== null) {
      deps.log.info('woke in {wokeMs}ms', { imp: name, wokeMs: guest.wokeMs });
    }

    return guest;
  };

  const startWake = () => {
    state.guest ??= wake();

    return state.guest;
  };

  const waitForGuest = async () => {
    const guest = await startWake();

    if (!isOpenFailure(guest)) {
      return guest;
    }

    // the wake may have failed while the login still saw the imp
    const refused = await settle(runCheck);

    return refused ?? guest;
  };

  const recordProgram = (
    startedAtMs: number,
    named: Pick<Imp, 'id' | 'name' | 'project'> | null,
    refusedWith: string | null,
  ) => {
    deps.access.recordCall({
      procedure: 'ssh',
      caller,
      reference: id,
      imp: named,
      startedAtMs,
      refusedWith,
    });
  };

  return {
    name,
    checkAccess: () => settle(runCheck),
    wakeForLogin: async () => {
      await startWake();
    },
    waitForGuest,
    waitForProgramGuest: async () => {
      const startedAtMs = deps.nowMs();

      const guest = await waitForGuest();

      if (isOpenFailure(guest)) {
        recordProgram(startedAtMs, imp, guest.code);
      }

      return guest;
    },
    readVM: () => settleChecked(() => deps.openGuest(caller, ask, { countAs: null })),
    openProgram: async (start, closed) => {
      const startedAtMs = deps.nowMs();

      // the row names the imp as it is now, which may have moved to another project
      const current = await settle(() => deps.readImp({ kind: 'id', id }));

      const opened = isOpenFailure(current)
        ? current
        : await settleChecked(() =>
            deps.openProgram(caller, id, by, {
              start,
              wakes: true,
              needsSetUp: false,
              signal: AbortSignal.any([ended, closed]),
            }),
          );

      const named = isOpenFailure(current) ? null : current;
      const refusedWith = isOpenFailure(opened) ? opened.code : null;

      recordProgram(startedAtMs, named, refusedWith);

      return opened;
    },
    openDial: (target) => settleChecked(() => deps.openDial(caller, ask, target)),
    openListener: (spec) => settleChecked(() => deps.openListener(caller, ask, spec)),
    openAccept: (client) => settleChecked(() => deps.openAccept(caller, ask, client)),
    closeGuestClient: async (client) => {
      const stream = await settle(() => deps.openAccept(caller, { ...ask, by: 'impd' }, client));

      if (!isOpenFailure(stream)) {
        stream.close();
      }
    },
  };
}

// The core knows an imp by its ID. The client reads the name that it logged in to, in the same words
// for an imp that is gone, hidden or out of its sight.
function toOpenFailure(refused: Refused, name: string): OpenFailure {
  const message =
    refused.code === 'NOT_FOUND' && isRecord(refused.data) && refused.data['kind'] === 'imp'
      ? `imp ${name} not found`
      : refused.message;

  return { kind: 'failed', code: refused.code, reason: `${refused.code}: ${message}` };
}
