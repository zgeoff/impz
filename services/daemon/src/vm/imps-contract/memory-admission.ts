import type { VmHandle } from '../../core/drivers/vm/vm-handle';
import type { ImpRecord } from '../../platform/db/list-imps';

export interface MemoryAdmission {
  readonly admit: (request: AdmissionRequest) => Promise<void>;

  // ends the charge of a VM that the caller saw exit, for an exit that no imp row records
  readonly release: (vmID: string) => void;
  readonly listChargedVMs: (impID: string) => readonly string[];
  readonly commitPool: (request: PoolCommitRequest) => Promise<void>;

  // whether this process admitted the VM and has not seen it exit; no caller keeps an answer of its
  // own
  readonly hasGrant: (vmID: string) => boolean;

  // records that the VM is about to launch, and throws for one with no grant
  readonly observeLaunch: (vmID: string) => void;

  // ends the charge of a start that was given up, and returns false when its VM may still run, which
  // keeps the charge
  readonly endStart: (vmID: string) => boolean;
  readonly observeAdoption: (previousVMID: string, vmID: string) => void;
  readonly observeSurvivor: (
    imp: ImpRecord | null,
    vmID: string,
    wholeMib: number,
    ramMib?: number,
  ) => void;
  readonly stop: (reason: Error) => void;
}

export interface AdmissionRequest {
  readonly vmId: string;
  readonly id: string;
  readonly name: string | null;
  readonly priorityName?: string | undefined;
  readonly reserveMib: number;
  readonly memoryMib: number;

  // the memory a guest on 2 MiB pages may take from the host's hugetlb pool
  readonly hugePagesMib?: number;

  // for an elastic guest on the pool, what it holds or is about to: the charge in place of
  // hugePagesMib on a host that can cap the VM at it
  readonly elasticPoolMib?: number;

  // the guest's VM, where it has one already that impd does not count as awake: the pool pages it
  // holds come off its charge
  readonly handle?: VmHandle;
  readonly maySleepImps?: boolean;

  // work no caller waits on, which yields to every waiting foreground admission
  readonly isBackground?: boolean;
  readonly signal?: AbortSignal;
}

export interface PoolCommitRequest {
  readonly vmId: string;
  readonly id: string;
  readonly name: string;
  readonly mib: number;
}

export interface PoolSettleRequest {
  readonly id: string;
  readonly handle: VmHandle;
  readonly baseMib: number;
  readonly pluggedMib: number;
  readonly requestedMib: number;
}
