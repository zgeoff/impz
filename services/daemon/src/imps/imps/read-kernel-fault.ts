import type { KernelFault } from '../../core/state/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpMemory, ImpVms } from './imp-context';

export function readKernelFault(context: ImpMemory & ImpVms, imp?: ImpRecord): KernelFault | null {
  const watch = context.kernelOops;
  const seenAt = watch.readOopsSeenAt();
  const startup = imp !== undefined && watch.startupVMs.get(imp.id) === imp.vmId;

  if (seenAt === null && !(startup && watch.isOopsed())) {
    return null;
  }

  return {
    bootID: watch.readCurrentBootId(),
    owners: watch.readOopsOwners(context.resources.listThreadOwners),
    seenAt: seenAt ?? Number.POSITIVE_INFINITY,
  };
}
