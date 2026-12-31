import { readOperation } from '@impz/durable';
import type { OperationRunner } from '@impz/durable';
import type { Config } from '../config';
import type { buildDeferredAdmission } from '../core/host-memory/build-deferred-admission';
import type { StartHookCalls } from '../core/life/hooks/types';
import { admitRecoveredBoot } from '../core/life/start/admit-recovered-boot';
import { createBoots } from '../core/life/start/create-boots';
import type { Boots } from '../core/life/start/types';
import { deriveSlotAddress } from '../host-net/net/derive-slot-address';
import type { SlotPlan } from '../host-net/net/derive-slot-address';
import { readSlotLease } from '../platform/db/read-slot-lease';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { VmRuntime } from '../vm/runtime/vm-runtime';
import type { ImpdDeps } from './impd-deps';
import type { resolveImpBoundaries } from './resolve-imp-boundaries';

interface BootParts extends Pick<StartHookCalls, 'requireStart'> {
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly findRuntime: () => VmRuntime;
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
    findVMs: () => parts.findRuntime().boots,
    findAddress: (slot) => deriveSlotAddress(slot, slotPlan),
    readLease: (by) => readSlotLease(deps.db, by),
    readOperation: (id) => readOperation(deps.db, id),
    hasGrant: parts.admission.hasGrant,
    admitRecovered: (params, signal) => admitRecoveredBoot(recovered, params, signal),
  });
}
