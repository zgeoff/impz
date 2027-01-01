import { readOperation } from '@impz/durable';
import type { OperationRunner } from '@impz/durable';
import type { VmDriver } from '../core/drivers/vm/types';
import type { SlotLeases } from '../core/life/leases/create-slot-leases';
import { readSlotLease } from '../core/life/leases/read-slot-lease';
import { createMemoryLoads } from '../core/life/load/create-memory-loads';
import type { LoadCalls, MemoryLoads } from '../core/life/load/types';
import type { LaunchCalls } from '../core/life/vms/types';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { ImpdDeps } from './impd-deps';

interface LoadParts {
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly findRuntime: () => VmDriver;

  // the imp service, which is built after the loads
  readonly findService: () => {
    readonly guestNetwork: Pick<SlotLeases, 'closeLease' | 'openLease'>;
    readonly wakeDependencies: LoadCalls & LaunchCalls;
  };
}

export function createImpdLoads(deps: Readonly<ImpdDeps>, parts: Readonly<LoadParts>): MemoryLoads {
  return createMemoryLoads({
    findRunner: parts.findRunner,
    findRuntime: parts.findRuntime,
    findCalls: () => parts.findService().wakeDependencies,
    readLease: (by) => readSlotLease(deps.db, by),
    openLease: (lease) => parts.findService().guestNetwork.openLease(lease),
    closeLease: (lease) => parts.findService().guestNetwork.closeLease(lease),
    readOperation: (id) => readOperation(deps.db, id),
    now: deps.clock.now,
  });
}
