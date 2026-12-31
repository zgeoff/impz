import { existsSync } from 'node:fs';
import type { WarmHost } from '@impz/api';
import * as z from 'zod';
import type { MoveHeader } from '../../features/moves/move-header';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { GuestLink } from '../../platform/db/slot-lease';
import { readColdBootReason } from '../../vm/runtime';
import { SnapshotMetaSchema } from '../../vm/sleep/snapshot-meta';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import { parsePartDigests } from '../../vm/storage/artifacts/parse-part-digests';
import { toArtifact } from '../../vm/storage/artifacts/to-artifact';
import type { Artifact } from '../../vm/storage/artifacts/types';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import type { ImpOpsConfig } from '../imp-ops-config';
import { readTicketWarm } from './move-ticket-warm';
import { pickDerivedWarmLink } from './pick-derived-warm-link';
import type { SetWarmFacts } from './pick-set-warm-refusal';
import { pickWarmLinkRefusal } from './pick-warm-link-refusal';
import { collectWarmMismatches } from './read-warm-host';

const DriveMetaSchema = z.object({ sha256: z.string() });

export interface SetWarmDeps {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly config: Pick<ImpOpsConfig, 'subnet' | 'guestNetns'>;
  readonly readIdentity: () => HostIdentity;
  readonly readWarmHost: () => WarmHost;
}

interface SetWarmRead {
  readonly facts: SetWarmFacts;

  // the guest's link as this host derives it, or null when the header names none
  readonly link: GuestLink | null;
  readonly sleep: Artifact | undefined;
  readonly drive: Artifact | undefined;
}

// What a set's warm part is, read from the fetched artifacts and from this host: the lengths and
// meta come from the artifacts that the wake will read, never from the header's copy.
export async function readSetWarmFacts(
  deps: Readonly<SetWarmDeps>,
  row: Readonly<MoveTicketRow>,
  warm: NonNullable<MoveHeader['warm']>,
  artifactIds: readonly string[],
): Promise<SetWarmRead> {
  const ticket = readTicketWarm(row);

  if (ticket === null) {
    throw new Error(`the ticket ${row.id} is not warm`);
  }

  const rows =
    artifactIds.length === 0
      ? []
      : await deps.db
          .selectFrom('artifacts')
          .selectAll()
          .where('id', 'in', [...artifactIds])
          .execute();

  const sleeps = rows.filter((found) => found.kind === 'sleep');
  const drives = rows.filter((found) => found.kind === 'system-drive');

  const known = new Set(['sleep', 'system-drive', 'move-disk', 'checkpoint-history']);

  const others = rows.filter((found) => !known.has(found.kind));
  const [sleepRow] = sleeps;
  const [driveRow] = drives;
  const sleep = sleepRow === undefined ? undefined : toArtifact(sleepRow);
  const drive = driveRow === undefined ? undefined : toArtifact(driveRow);
  const meta = SnapshotMetaSchema.safeParse(sleep?.meta);

  const sleepDigests =
    sleepRow === undefined ? null : parsePartDigests(sleepRow.part_digests, ['vmstate', 'mem']);

  const driveDigests =
    driveRow === undefined ? null : parsePartDigests(driveRow.part_digests, ['disk']);

  const driveMeta = DriveMetaSchema.safeParse(drive?.meta);
  const ownDrivePath = buildSystemDrivePath(deps.dataDir, ticket.driveSha256);
  const address = deriveSlotAddress(warm.move.slot, { subnet: deps.config.subnet, portBase: 0 });
  const derived = pickDerivedWarmLink(warm.link, address);

  const linkRefusal =
    'refusal' in derived
      ? derived.refusal
      : pickWarmLinkRefusal(
          derived.link,
          deps.config.guestNetns !== null,
          buildHostTapLink(address),
        );

  const probeDrive = (path: string): boolean =>
    path === ownDrivePath && (existsSync(path) || (drive !== undefined && driveDigests !== null));

  return {
    link: 'link' in derived ? derived.link : null,
    sleep,
    drive,
    facts: {
      slot: row.slot,
      ticket,
      header: warm,
      ownDrivePath,
      artifacts: { sleep: sleeps.length, drive: drives.length, other: others.length },
      sleep: {
        meta: meta.success ? meta.data : null,
        vmstateBytes: sleepDigests?.parts.vmstate?.sizeBytes ?? null,
        memBytes: sleepDigests?.parts.mem?.sizeBytes ?? null,
      },
      drive:
        drive === undefined
          ? null
          : {
              sha256: driveMeta.success ? driveMeta.data.sha256 : null,
              bytes: driveDigests?.parts.disk?.sizeBytes ?? null,
            },
      mismatches: collectWarmMismatches(warm.move, deps.readWarmHost()),
      linkRefusal,
      coldBootReason: meta.success
        ? readColdBootReason(meta.data, deps.readIdentity(), probeDrive)
        : null,
    },
  };
}
