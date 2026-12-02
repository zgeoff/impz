import { readOperationsOfKind } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import * as z from 'zod';
import { BOOT_KIND } from './boot-params';

const BootedParamsSchema = z.object({ vmId: z.string() });

// The VM IDs that a boot operation launched, whether it is open or has ended.
export async function readBootedVmIds(db: DurableQueries): Promise<ReadonlySet<string>> {
  const boots = await readOperationsOfKind(db, BOOT_KIND);

  const ids = new Set<string>();

  for (const boot of boots) {
    const booted = BootedParamsSchema.safeParse(boot.params);

    if (booted.success) {
      ids.add(booted.data.vmId);
    }
  }

  return ids;
}
