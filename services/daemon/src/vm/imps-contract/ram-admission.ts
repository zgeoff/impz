import type { VmHandle } from './vm-handle';

export interface AdmissionRequest {
  readonly id: string;
  readonly name: string | null;
  readonly priorityName?: string | undefined;
  readonly reserveMib: number;
  readonly memoryMib: number;

  // the memory a guest on 2 MiB pages may take from the host's hugetlb pool
  readonly hugePagesMib?: number;

  // the guest's VM, where it has one already that impd does not count as awake: the pool pages it
  // holds come off its charge
  readonly handle?: VmHandle;
  readonly maySleepImps?: boolean;

  // work no caller waits on, which yields to every waiting foreground admission
  readonly isBackground?: boolean;
}

export interface RamAdmission {
  readonly admit: (request: AdmissionRequest) => Promise<void>;
  readonly release: (id: string) => void;
}
