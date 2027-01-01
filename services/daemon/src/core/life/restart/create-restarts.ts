import type { OperationIdSource, OperationRunner } from '@impz/durable';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { HeldRecord } from '../../turns/types';
import { buildChildBoot } from '../boot/build-child-boot';
import type { BootDependencies, ChildVmOps } from '../boot/build-child-boot';
import type { createRestartOperation } from './create-restart-operation';
import type { RestartCalls } from './types';

type Runner = OperationRunner<ImpTransaction>;

interface RestartsDeps
  extends BootDependencies, Pick<RestartCalls, 'prepareRestart' | 'startHooks'> {
  readonly ops: ChildVmOps & { readonly observeStop: RestartCalls['halt'] };
  readonly restarts: Pick<ReturnType<typeof createRestartOperation>, 'queue' | 'runHeld'>;
  readonly ids: OperationIdSource;
  readonly findRunner: () => Runner;

  // the VMs that the startup adoption found, by imp ID
  readonly adoptedHandles: ReadonlyMap<
    string,
    { readonly vmId: string; readonly hasLiveStrays?: boolean }
  >;
  readonly listParked: () => readonly { readonly id: string }[];
}

export interface Restarts {
  readonly startRestart: (imp: HeldRecord) => Promise<void>;

  // goes on with a restart that was cut, under its imp's turn
  readonly resumeRestart: (imp: HeldRecord, id: string) => Promise<void>;
}

export function createRestarts(deps: RestartsDeps): Restarts {
  const buildCalls = (recovering: boolean): RestartCalls => ({
    ...buildChildBoot(deps, deps.ops, recovering),
    db: deps.db,
    startHooks: deps.startHooks,
    prepareRestart: deps.prepareRestart,
    halt: deps.ops.observeStop,
    rememberStartup: deps.faults.rememberStartup,
    hasStrays: (imp) => {
      const adopted = deps.adoptedHandles.get(imp.id);

      return adopted?.vmId === imp.vmId && adopted?.hasLiveStrays === true;
    },
  });

  const runRestart = async (
    imp: HeldRecord,
    id: string,
    guard?: Parameters<Runner['run']>[1],
  ): Promise<void> => {
    const recovering = guard === undefined;

    await deps.restarts.runHeld({ imp, calls: buildCalls(recovering), recovering }, id, {
      run: (operationId) => deps.findRunner().run(operationId, guard),
    });

    if (!deps.listParked().some((entry) => entry.id === id)) {
      deps.faults.forgetEnd(imp.id);
    }
  };

  return {
    startRestart: async (imp) => {
      const queued = await deps.restarts.queue(imp, deps.db, deps.ids);

      await runRestart(imp, queued.id, queued.guard);
    },
    resumeRestart: (imp, id) => runRestart(imp, id),
  };
}
