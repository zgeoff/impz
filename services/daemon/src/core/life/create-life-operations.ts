import { readOperation } from '@impz/durable';
import type {
  JsonValue,
  OperationDefinition,
  OperationIdSource,
  OperationRunner,
} from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { createMemoryCapture } from '../capture/create-memory-capture';
import type { MemoryCapture } from '../capture/create-memory-capture';
import { defineCreateOperation } from '../create/define-create-operation';
import type { CreateOperation, CreateSteps } from '../create/types';
import { findImpHandle } from '../drivers/vm/find-imp-handle';
import type { MemoryAdmission } from '../host-memory/memory-admission';
import type { LifeContext } from './create-life-context';
import { createWakeDependencies } from './create-wake-dependencies';
import { createGrowOperation } from './grow/create-grow-operation';
import { readSlotLease } from './leases/read-slot-lease';
import { createMemoryLoads } from './load/create-memory-loads';
import type { LoadCalls, MemoryLoads } from './load/types';
import { createParkedRemovals } from './remove/create-parked-removals';
import { createRestartOperation } from './restart/create-restart-operation';
import { createRestoreOperation } from './restore/create-restore-operation';
import { createMemoryDrops } from './saved-memory/create-memory-drops';
import type { MemoryDrops } from './saved-memory/create-memory-drops';
import { createMemorySaves } from './sleep/create-memory-saves';
import type { MemorySaves } from './sleep/types';
import { admitRecoveredBoot } from './start/admit-recovered-boot';
import { createBoots } from './start/create-boots';
import { holdSurvivorPool } from './start/hold-survivor-pool';
import type { Boots } from './start/types';
import { createStoredStops } from './stop/create-stored-stops';
import type { StoredStops } from './stop/create-stored-stops';
import { createVMStops } from './stop/create-vm-stops';
import type { VMStops } from './stop/create-vm-stops';
import { readStopGuest } from './stop/read-stop-guest';
import type { StopPart } from './stop/types';
import { createSleepVMs } from './vms/create-sleep-vms';
import type { WakeDependencies } from './vms/types';

interface LifeOperationDeps {
  readonly context: LifeContext;
  readonly admission: MemoryAdmission;
  readonly ids: OperationIdSource;
  readonly readStopParts: () => readonly StopPart[];
  readonly abandonedCaptures: Parameters<typeof createParkedRemovals>[0]['abandonedCaptures'];

  // the runner is built from these definitions, and the steps of a create start VMs through it
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly findCreateSteps: () => CreateSteps;
}

export interface LifeOperations {
  // what the steps of a start, a sleep and a capture ask of impd
  readonly calls: LoadCalls & WakeDependencies;
  readonly boots: Boots;
  readonly loads: MemoryLoads;
  readonly saves: MemorySaves;
  readonly memoryCapture: MemoryCapture;
  readonly drops: MemoryDrops;
  readonly vmStops: VMStops;
  readonly storedStops: StoredStops;

  // the create
  readonly definition: CreateOperation;
  readonly grows: ReturnType<typeof createGrowOperation>;
  readonly restores: ReturnType<typeof createRestoreOperation>;
  readonly restarts: ReturnType<typeof createRestartOperation>;
  readonly removals: ReturnType<typeof createParkedRemovals>;
  readonly definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[];
}

// Every operation in an imp's life, with the steps that each one runs
export function createLifeOperations(deps: Readonly<LifeOperationDeps>): LifeOperations {
  const context = deps.context;
  const db = context.db;
  const now = context.now;
  const vms = context.vms;
  const ids = deps.ids;
  const findRunner = deps.findRunner;
  const calls = createWakeDependencies(context);
  const drops = createMemoryDrops(context);

  const vmStops = createVMStops({
    ...context,
    dropMemory: drops.dropMemory,
    holdSurvivor: (imp) => {
      holdSurvivorPool(context, imp, findImpHandle(imp));
    },
  });

  const storedStops = createStoredStops({
    db,
    ids,
    findRunner,
    readParts: deps.readStopParts,
    startTimer: context.clock.schedule,
    readGuest: (imp, signal) => readStopGuest(vms, imp, signal),
    observeStop: vmStops.observeStop,
  });

  const shared = {
    findRunner,
    findRuntime: () => vms,
    findCalls: () => calls,
    readOperation: (id: string) => readOperation(db, id),
    readLease: (by: Parameters<typeof readSlotLease>[1]) => readSlotLease(db, by),
    now,
  };

  const boots = createBoots({
    ...shared,
    findAddress: context.findAddress,
    admitRecovered: (params, signal) =>
      admitRecoveredBoot(
        {
          db,
          config: context.config,
          admission: deps.admission,
          requireStart: context.startHooks.requireStart,
          probeUffdDevice: context.probeUffdDevice,
        },
        params,
        signal,
      ),
  });

  const loads = createMemoryLoads({
    ...shared,
    openLease: context.guestNetwork.openLease,
    closeLease: context.guestNetwork.closeLease,
  });

  const saves = createMemorySaves({
    ...shared,
    prepareSleepRows: storedStops.prepareSleepRows,
    storage: context.storage,
    artifacts: context.artifacts,
  });

  const memoryCapture = createMemoryCapture({
    findVMs: createSleepVMs(shared),
    findCalls: shared.findCalls,
    storage: context.storage,
    now,
  });

  const definition = defineCreateOperation(deps.findCreateSteps);
  const grows = createGrowOperation();
  const restores = createRestoreOperation();
  const restarts = createRestartOperation();

  const removals = createParkedRemovals({
    ids,
    findRunner,
    prepareRemoval: storedStops.prepareRemoval,
    abandonedCaptures: deps.abandonedCaptures,
  });

  return {
    calls,
    boots,
    loads,
    saves,
    memoryCapture,
    drops,
    vmStops,
    storedStops,
    definition,
    grows,
    restores,
    restarts,
    removals,
    definitions: [
      ...saves.definitions,
      ...boots.definitions,
      ...loads.definitions,
      definition,
      storedStops.definition,
      grows.definition,
      restores.definition,
      restarts.definition,
      removals.definition,
    ],
  };
}
