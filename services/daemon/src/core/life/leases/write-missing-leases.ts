import { buildHostTapLink } from '../../../host-net/leases/build-host-tap-link';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import { listImps } from '../../../platform/db/list-imps';
import { listSlotLeases } from '../../../platform/db/list-slot-leases';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { readGuestLink } from '../../../platform/db/read-guest-link';
import { readOpenRemovals } from '../../../platform/db/read-open-removals';
import { writeSlotLease } from '../../../platform/db/write-slot-lease';

interface MissingLeaseDeps {
  readonly db: ImpDatabase;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly mintLeaseId: () => string;

  // the MAC of a tap that exists, or null
  readonly readTapMac: (tap: string) => string | null;
}

// Gives each imp from before slot leases an open `host-tap` lease on the tap it uses, with its own
// MAC as the gateway's. An imp whose row stores a link keeps it: its first wake leases that link.
// Returns how many it wrote.
export async function writeMissingLeases(deps: Readonly<MissingLeaseDeps>): Promise<number> {
  const imps = await listImps(deps.db);
  const leases = await listSlotLeases(deps.db);

  // After network commits, only the row reserves the slot until deletion.
  const removals = await readOpenRemovals(deps.db);

  const heldImps = new Set([
    ...leases.map((lease) => lease.impId),
    ...removals.map((work) => work.targetId),
  ]);

  const heldSlots = new Set(leases.map((lease) => lease.slot));

  let written = 0;

  for (const imp of imps) {
    if (heldImps.has(imp.id) || heldSlots.has(imp.slot)) {
      continue;
    }

    if ((await readGuestLink(deps.db, imp.id)) !== null) {
      continue;
    }

    const derived = deps.findAddress(imp.slot);
    const address = { ...derived, hostMac: deps.readTapMac(derived.tap) ?? derived.hostMac };

    await deps.db.transaction().execute((trx) =>
      writeSlotLease(trx, {
        slot: imp.slot,
        impId: imp.id,
        leaseId: deps.mintLeaseId(),
        state: 'open',
        outsideIp: address.guestIp,
        outsideIp6: address.guestIp6,
        link: buildHostTapLink(address),
        attachment: { kind: 'host-tap', tap: address.tap },
      }),
    );

    written += 1;
  }

  return written;
}
