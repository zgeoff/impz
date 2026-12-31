import type { Config } from '../config';
import type { Files } from '../core/files/types';
import type { openGuest } from '../core/uses/open-guest';
import type { CheckedTarget } from '../core/write-imp/ask';
import { createSessionLogStore } from '../drivers/session-logs/create-session-log-store';
import type { ImpRecord } from '../platform/db/list-imps';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import type { SessionsDeps } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import { toSessionImp } from './to-session-imp';

export interface SessionRuntime {
  readonly openGuest: (
    target: CheckedTarget,
    options:
      | { readonly countAs: 'exec'; readonly mode: 'wake' }
      | { readonly countAs: null; readonly mode: 'now' },
  ) => ReturnType<typeof openGuest<ImpRecord>>;
  readonly dialImp: (imp: Pick<ImpRecord, 'name' | 'vmId'>) => AgentDial;
}

export type SessionsAssembly = Pick<
  SessionsDeps,
  'store' | 'limits' | 'startTimer' | 'withRoom' | 'dialImp' | 'lookAtGuest'
> & { readonly openGuest: SessionRuntime['openGuest'] };

export function createSessionsLink(
  config: Config,
  deps: Pick<ImpdDeps, 'storage' | 'clock' | 'imps'>,
  readImps: () => SessionRuntime,
  readFiles: () => Pick<Files, 'withRoom'>,
): SessionsAssembly {
  const store = createSessionLogStore(config.dataDir, deps.storage.resolveImpPaths);

  return {
    store: { ...store, createLog: deps.imps?.createLog ?? store.createLog },
    limits: config.sessionLog,
    startTimer: deps.clock.schedule,
    withRoom: (bytes, write) => readFiles().withRoom(bytes, write),
    dialImp: (imp) => readImps().dialImp({ name: imp.name, vmId: imp.vmID }),
    openGuest: (target, use) => readImps().openGuest(target, use),
    lookAtGuest: async (imp) => {
      const runtime = readImps();

      const guest = await runtime.openGuest(
        { kind: 'resolved', imp },
        { countAs: null, mode: 'now' },
      );

      return {
        imp: toSessionImp(guest.imp),
        dial: guest.available ? runtime.dialImp(guest.imp) : null,
        isGone: !guest.available && guest.isGone,
        end: guest.end,
      };
    },
  };
}
