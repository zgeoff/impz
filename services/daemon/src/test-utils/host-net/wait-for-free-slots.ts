import { expect } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import type { ImpDatabase } from '../../platform/db/open-database';

// The removal of an imp answers before its slot is free. This waits until no imp holds a slot.
export async function waitForFreeSlots(db: ImpDatabase): Promise<void> {
  await waitFor(async () => {
    const leases = await listSlotLeases(db);

    expect(leases).toBeEmpty();
  });
}
