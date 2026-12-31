import { readOperationsOfKind } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import * as z from 'zod';
import { BOOT_KIND, RESTORE_BOOT_KIND } from '../../../vm/runtime/boot-params';
import { TEMPLATE_RESTORE_KIND } from '../../../vm/runtime/wake-params';

const BootedParamsSchema = z.object({ vmId: z.string() });

// The VM IDs that a boot operation or a boot template's restore launched, whether it is open or has
// ended. A restore that succeeded before its caller wrote the imp's row is a cold boot that no row
// names, so a restart stops it as one, and never adopts it as a woken VM.
export async function readBootedVmIds(db: DurableQueries): Promise<ReadonlySet<string>> {
  const boots = [
    ...(await readOperationsOfKind(db, BOOT_KIND)),
    ...(await readOperationsOfKind(db, RESTORE_BOOT_KIND)),
    ...(await readOperationsOfKind(db, TEMPLATE_RESTORE_KIND)),
  ];

  const ids = new Set<string>();

  for (const boot of boots) {
    const booted = BootedParamsSchema.safeParse(boot.params);

    if (booted.success) {
      ids.add(booted.data.vmId);
    }
  }

  return ids;
}
