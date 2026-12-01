export type Vmm = 'firecracker' | 'vz';

// What code outside vm/ holds in place of a pid or a Firecracker path.
export interface VmHandle {
  readonly vmm: Vmm;

  // minted once per launch, or once when impd adopts a VM an older impd started; never reused
  readonly vmId: string;
}

const VM_ID_PREFIX = 'v_';

export function buildVmId(): string {
  return `${VM_ID_PREFIX}${crypto.randomUUID().replaceAll('-', '')}`;
}

export function buildFirecrackerHandle(vmId: string): VmHandle {
  return { vmm: 'firecracker', vmId };
}
