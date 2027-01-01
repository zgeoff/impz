import { listImps } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { HostResources } from '../vm/host/host-resources';
import { NO_MEMORY_LIMIT } from '../vm/host/memory-limit';
import { readVmIdentity } from '../vm/sleep/vm-identity';
import { buildImpPaths } from '../vm/storage/build-imp-paths';
import { findImpHandle } from './drivers/vm/find-imp-handle';
import type { VmDriver } from './drivers/vm/types';
import type { Beginner } from './events/create-beginner';
import type { DeferredAdmission } from './host-memory/build-deferred-admission';
import { createMemoryController } from './host-memory/elastic/memory-controller';
import type { ElasticImp, MemoryController } from './host-memory/elastic/memory-controller';
import { NO_HOTPLUG } from './host-memory/elastic/no-hotplug';
import type { PluggedSizes } from './host-memory/elastic/plugged-sizes';
import type { SwapActivity } from './host-memory/elastic/swap-activity';
import { createRamGovernor } from './host-memory/ram-governor';
import type { MemoryDeps, RamGovernor } from './host-memory/ram-governor';
import type { PriorityRam } from './host-memory/types';
import type { Imps } from './life/create-life';

export interface MemorySettings {
  readonly dataDir: string;
  readonly ramBudgetMib: number;
  readonly priorityRam: PriorityRam | null;
  readonly memoryShrinkAfterMs: number;
  readonly memorySwapInMibPerS: number;
}

// what the host says of its VMs and their memory
export interface MemoryReadings extends Pick<
  MemoryDeps,
  'listAwake' | 'probeStartGone' | 'probeTemplateGone' | 'readRemovalExits'
> {
  readonly readRamMib: (imp: Pick<ElasticImp, 'handle'>) => Promise<number | null>;
}

interface HostMemoryDeps {
  readonly db: ImpDatabase;
  readonly settings: MemorySettings;
  readonly host: HostResources;
  readonly vms: Pick<VmDriver, 'hotplug'>;
  readonly readings: MemoryReadings;
  readonly imps: Imps;

  // every start asks this admission, which the governor answers once it exists
  readonly deferred: DeferredAdmission;
  readonly pluggedSizes: PluggedSizes;
  readonly swapActivity: SwapActivity;
  readonly beginner: Pick<Beginner, 'runApart'>;
  readonly background: MemoryDeps['background'];
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly wait: (durationMs: number) => Promise<void>;
}

export interface HostMemory {
  readonly memory: MemoryController;
  readonly governor: RamGovernor;
}

// Who may take the host's memory: the controller sizes the guests that run, and the governor admits
// each start
export function createHostMemory(deps: Readonly<HostMemoryDeps>): HostMemory {
  const settings = deps.settings;
  const deferred = deps.deferred;
  const host = deps.host;
  const imps = deps.imps;
  const readings = deps.readings;
  const isBusy = (id: string) => imps.isImpBusy(id) || imps.tracker.count(id) > 0;

  const memory = createMemoryController({
    listElastic: () => listElasticImps(deps.db, settings.dataDir, deps.vms),
    hotplug: deps.vms.hotplug ?? NO_HOTPLUG,
    isLocked: (id) => imps.isImpBusy(id),
    isBusy,
    tryWhileRunning: imps.tryWhileRunning,
    admitGrow: deferred.admitGrow,
    raiseGrow: deferred.raiseGrow,
    releaseGrow: deferred.releaseGrow,
    keepGrow: deferred.keepGrow,
    pool: { isStale: deferred.isPoolStale, beginReading: deferred.beginPoolReading },
    limit: host.memoryLimit ?? NO_MEMORY_LIMIT,
    readRamMib: readings.readRamMib,
    setPluggedMib: deps.pluggedSizes.write,
    shrinkAfterMs: settings.memoryShrinkAfterMs,
    swapInMibPerS: settings.memorySwapInMibPerS,
    swapActivity: deps.swapActivity,
    now: deps.now,
  });

  const governor = createRamGovernor({
    ...readings,
    budgetMib: settings.ramBudgetMib,
    background: deps.background,
    priority: settings.priorityRam,
    host,
    readLockedMib: () => imps.bootTemplates?.readLockedMib() ?? 0,
    isBusy,
    trySleep: (id, why) =>
      deps.beginner.runApart(() => imps.trySleep({ id, why, lastUseMs: null })),
    readDiskFullError: imps.readDiskFullError,
    tryUnplug: memory.tryUnplug,
    reclaimPool: memory.reclaimIdlePool,
    events: imps.events,
    now: deps.now,
    monotonicNow: deps.monotonicNow,
    wait: deps.wait,
  });

  deferred.attach(governor);

  return { memory, governor };
}

async function listElasticImps(
  db: ImpDatabase,
  dataDir: string,
  vms: Pick<VmDriver, 'hotplug'>,
): Promise<ElasticImp[]> {
  const listed = await listImps(db);

  return listed.flatMap((imp) => {
    const handle = findImpHandle(imp);

    if (
      vms.hotplug === null ||
      imp.state !== 'running' ||
      handle === null ||
      imp.maxMemoryMib <= imp.memoryMib
    ) {
      return [];
    }

    const booted = readVmIdentity(buildImpPaths(dataDir, imp.id));

    return [
      {
        id: imp.id,
        name: imp.name,
        handle,
        memoryMib: imp.memoryMib,
        maxMemoryMib: imp.maxMemoryMib,
        agentVersion: booted?.agentVersion,
        isOnPool: booted?.hugePages === '2M',
      },
    ];
  });
}
