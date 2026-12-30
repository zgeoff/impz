import { isImpAllowed } from '@impz/api';
import type { AdmissionRequest } from '../../vm/imps-contract/memory-admission';
import type { PriorityRam } from '../../vm/vm-config';

interface NamedImp {
  readonly id: string;
  readonly name: string;
  readonly handle?: { readonly vmId: string };
}

export interface PriorityAdmissions {
  readonly isPriority: (name: string | null) => boolean;
  readonly isPriorityRequest: (request: Readonly<AdmissionRequest>) => boolean;
  readonly isPriorityImp: (imp: Readonly<NamedImp>) => boolean;
  readonly isAdmittedPriority: (id: string) => boolean;
  readonly recordAdmission: (request: Readonly<AdmissionRequest>) => void;
  readonly transfer: (previousVMID: string, vmID: string) => void;
  readonly release: (id: string) => void;
}

export function createPriorityAdmissions(priority: PriorityRam | null): PriorityAdmissions {
  const admitted = new Set<string>();

  const isPriority = (name: string | null): boolean =>
    priority !== null && name !== null && isImpAllowed(priority.patterns, name);

  const isPriorityRequest = (request: Readonly<AdmissionRequest>): boolean =>
    isPriority(request.priorityName ?? request.name);

  return {
    isPriority,
    isPriorityRequest,
    isPriorityImp: (imp) => admitted.has(imp.handle?.vmId ?? imp.id) || isPriority(imp.name),
    isAdmittedPriority: (id) => admitted.has(id),
    recordAdmission: (request) => {
      if (isPriorityRequest(request)) {
        admitted.add(request.vmId);
      } else {
        admitted.delete(request.vmId);
      }
    },
    transfer: (previousVMID, vmID) => {
      if (admitted.delete(previousVMID)) {
        admitted.add(vmID);
      }
    },
    release: (id) => {
      admitted.delete(id);
    },
  };
}
