import { readOperation } from '@impz/durable';
import type { OperationRunner } from '@impz/durable';
import type { Config } from '../config';
import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import type { SlotPlan } from '../core/drivers/network/derive-slot-address';
import type { VmDriver } from '../core/drivers/vm/types';
import type { buildDeferredAdmission } from '../core/host-memory/build-deferred-admission';
import type { StartHookCalls } from '../core/life/hooks/types';
import { readSlotLease } from '../core/life/leases/read-slot-lease';
import { admitRecoveredBoot } from '../core/life/start/admit-recovered-boot';
import { createBoots } from '../core/life/start/create-boots';
import type { Boots } from '../core/life/start/types';
import type { LaunchCalls } from '../core/life/vms/types';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { ImpdDeps } from './impd-deps';
import type { resolveImpBoundaries } from './resolve-imp-boundaries';

interface BootParts extends Pick<StartHookCalls, 'requireStart'> {
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly findRuntime: () => VmDriver;

  // the imp service, which is built after the boots
  readonly findService: () => { readonly wakeDependencies: LaunchCalls };
  readonly admission: ReturnType<typeof buildDeferredAdmission>['admission'];
  readonly boundaries: Pick<ReturnType<typeof resolveImpBoundaries>, 'probeUffdDevice'>;
}

export function createImpdBoots(
  config: Config,
  deps: Readonly<ImpdDeps>,
  slotPlan: SlotPlan,
  parts: Readonly<BootParts>,
): Boots {
  const recovered = {
    db: deps.db,
    config,
    admission: parts.admission,
    requireStart: parts.requireStart,
    probeUffdDevice: parts.boundaries.probeUffdDevice,
  };

  return createBoots({
    findRunner: parts.findRunner,
    findRuntime: parts.findRuntime,
    findCalls: () => parts.findService().wakeDependencies,
    findAddress: (slot) => deriveSlotAddress(slot, slotPlan),
    readLease: (by) => readSlotLease(deps.db, by),
    readOperation: (id) => readOperation(deps.db, id),
    admitRecovered: (params, signal) => admitRecoveredBoot(recovered, params, signal),
    now: deps.clock.now,
  });
}
