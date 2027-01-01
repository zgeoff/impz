import { pickGuestNic } from '../../core/drivers/network/pick-guest-nic';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';

interface Nic {
  readonly netns: string | null;
  readonly tap: string | null;
}

interface AttachedNicParts {
  readonly db: ImpDatabase;
  readonly fake: { readonly attachments: ReadonlyMap<string, Nic> };
}

interface AttachedNic {
  readonly name: string;

  // what the imp's VM attached to, which is null for a VM that nothing attached
  readonly observed: Nic | null;

  // what the lease that the imp holds names, which is null for an imp with no lease
  readonly leased: Nic | null;
}

// The tap and the namespace that each imp's VM attached to, beside those of the lease that the imp
// holds, by imp name.
export async function readAttachedNics(ctx: Readonly<AttachedNicParts>): Promise<AttachedNic[]> {
  const imps = await listImps(ctx.db);
  const leases = await listSlotLeases(ctx.db);

  return imps
    .filter((imp) => imp.vmId !== null)
    .map((imp) => {
      const lease = leases.find((held) => held.impId === imp.id);

      return {
        name: imp.name,
        observed: (imp.vmId === null ? undefined : ctx.fake.attachments.get(imp.vmId)) ?? null,
        leased: lease === undefined ? null : pickGuestNic(lease),
      };
    })
    .toSorted((first, second) => first.name.localeCompare(second.name));
}
