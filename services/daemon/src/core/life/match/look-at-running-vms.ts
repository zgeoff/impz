import { listImps } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { KernelOopsWatch } from '../../../vm/host/create-kernel-oops-watch';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { VMSightings } from './create-vm-sightings';

interface LookDependencies {
  readonly kernelOops: Pick<KernelOopsWatch, 'readFlag'>;
  readonly sightings: Pick<VMSightings, 'lookAt'>;
  readonly faults: Pick<ReturnType<typeof createKernelFaultReader>, 'rememberClearSample'>;
}

interface PassDependencies {
  readonly db: ImpDatabase;
  readonly kernelOops: Pick<KernelOopsWatch, 'readFlag'>;
  readonly sightings: Pick<VMSightings, 'lookAt' | 'startPass'>;
  readonly faults: Pick<
    ReturnType<typeof createKernelFaultReader>,
    'sampleKernelFault' | 'startSample'
  >;
}

// Looks at each VM that runs, for what can't be read once it is gone: when it last lived, and which
// threads it had. A fault of the host's kernel names the threads that it killed.
export async function lookAtRunningVMs(deps: PassDependencies): Promise<void> {
  const finishSample = deps.faults.startSample();
  const finishPass = deps.sightings.startPass();

  const imps = await listImps(deps.db);

  const running = new Set<string>();

  for (const imp of imps) {
    if (imp.state !== 'running' || imp.vmId === null) {
      continue;
    }

    running.add(imp.vmId);

    await deps.sightings.lookAt(buildFirecrackerHandle(imp.vmId));
  }

  const flag = deps.kernelOops.readFlag();

  finishSample(imps, flag === 'clear');

  if (flag === 'set') {
    deps.faults.sampleKernelFault();
  }

  finishPass(running);
}

// The first look at a VM that impd started or took over
export async function lookAtNewVM(
  deps: LookDependencies,
  impID: string,
  handle: VmHandle,
): Promise<void> {
  await deps.sightings.lookAt(handle);

  if (deps.kernelOops.readFlag() === 'clear') {
    deps.faults.rememberClearSample(impID, handle.vmId);
  }
}
