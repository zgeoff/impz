import { readImpById } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { BootParams } from '../../../vm/runtime/boot-params';
import type { StartHookCalls } from '../hooks/types';
import { admitColdVm } from './admit-cold-vm';
import { getColdPoolCharge } from './get-pool-charge-mib';

type RecoveredBootDependencies = Parameters<typeof admitColdVm>[0] &
  Pick<StartHookCalls, 'requireStart'> & { readonly db: ImpDatabase };

// Asks for the memory of a boot that a restart cut before it launched, and asks the parts again. It
// puts no other imp to sleep for it, because nobody waits for the boot.
export async function admitRecoveredBoot(
  deps: Readonly<RecoveredBootDependencies>,
  params: BootParams,
  signal: AbortSignal,
): Promise<void> {
  const imp = await readImpById(deps.db, params.impId);

  if (imp === undefined) {
    throw new Error(`imp ${params.impId} is gone`);
  }

  await admitColdVm(
    deps,
    {
      id: imp.id,
      name: imp.name,
      memoryMib: params.memoryMib,
      maxMemoryMib: params.maxMemoryMib,
    },
    params.vmId,
    {
      hugePages: params.hugePages ?? 'None',
      maySleepImps: false,
      signal,
      getPoolCharge: getColdPoolCharge,
    },
  );

  await deps.requireStart(imp, signal);
}
