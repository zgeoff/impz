import type { Counters } from './create-impd-tables';
import type { CommandDrivers, TunnelImps } from './create-parts';
import type { ImpdDeps } from './impd-deps';

type Runtime = Omit<CommandDrivers['programRuntime'], 'dial' | 'findPaths'> &
  Counters &
  TunnelImps & {
    readonly dialImp: CommandDrivers['programRuntime']['dial'];
    readonly sendToAgent: CommandDrivers['sendToAgent'];
  };

export function wireImpdRuntime(
  deps: Readonly<ImpdDeps>,
  readRuntime: () => Runtime,
  createAudit: NonNullable<CommandDrivers['createAudit']>,
): {
  readonly counters: Counters;
  readonly commands: CommandDrivers;
  readonly tunnelImps: TunnelImps;
} {
  return {
    counters: {
      countTurnQueue: (id) => readRuntime().countTurnQueue(id),
      withImp: (target, work) => readRuntime().withImp(target, work),
      requireRunningImp: (imp) => readRuntime().requireRunningImp(imp),
      tracker: { count: (id, kind) => readRuntime().tracker.count(id, kind) },
    },
    commands: {
      programRuntime: {
        openGuest: (target, options) => readRuntime().openGuest(target, options),
        withImp: (target, work, options) => readRuntime().withImp(target, work, options),
        dial: (imp) => readRuntime().dialImp(imp),
        findPaths: deps.storage.resolveImpPaths,
      },
      sendToAgent: (target, send, feature) => readRuntime().sendToAgent(target, send, feature),
      agent: deps.agent,
      now: deps.clock.now,
      createAudit,
    },
    tunnelImps: {
      readImpRecord: (reference) => readRuntime().readImpRecord(reference),
      readImp: (target) => readRuntime().readImp(target),
      openDial: (...args) => readRuntime().openDial(...args),
      openListener: (...args) => readRuntime().openListener(...args),
      openAccept: (...args) => readRuntime().openAccept(...args),
    },
  };
}
