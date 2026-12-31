import invariant from 'tiny-invariant';
import type { ArtifactService } from '../../core/files/artifacts/types';
import { buildSleepTag } from '../../core/files/build-sleep-tag';
import { parseSetHeader } from '../../features/moves/parse-set-header';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { writeGuestLink } from '../../platform/db/write-guest-link';
import { ImpdError } from '../../platform/errors/impd-error';
import { writeVmIdentity } from '../../vm/sleep/vm-identity';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import { installSetDrive } from './install-set-drive';
import type { MoveReceiveProgress } from './move-receive-progress';
import { readTicketWarm } from './move-ticket-warm';
import { requireSetWarm } from './require-set-header';
import type { SetMoveReceiveParts } from './types';

// Gives the staged imp of a warm move what its wake reads: the system drive at this host's own
// path, the link and VM identity as this host derives them, and the fetched memory as its sleep
// memory. Every write repeats safely, so a restart of the step runs them again.
export async function writeSetWarm(
  deps: Readonly<{
    db: ImpDatabase;
    artifacts: Pick<ArtifactService, 'holdArtifact'>;
    parts: SetMoveReceiveParts;
  }>,
  row: Readonly<MoveTicketRow>,
  progress: Readonly<MoveReceiveProgress>,
): Promise<void> {
  const ticket = readTicketWarm(row);

  if (ticket === null) {
    return;
  }

  const parsed = parseSetHeader(progress.annotations, true);

  invariant('header' in parsed && parsed.header.warm !== null, 'a checked set has a warm header');

  const header = parsed.header;
  const headerWarm = parsed.header.warm;

  const warm = await requireSetWarm({ db: deps.db, ...deps.parts }, headerWarm, row, progress);

  // The guest knows its gateway by the slot's MAC, and a tap that a failed destroy left in the slot
  // may have another MAC. A lease would have kept the slot taken.
  await deps.parts.imps.guestNetwork.removeStrayTap(headerWarm.move.slot);

  const ownDrivePath = buildSystemDrivePath(deps.parts.dataDir, ticket.driveSha256);

  if (warm.driveKey !== undefined) {
    const from = await deps.parts.storage.openPart(warm.driveKey, 'disk');

    await installSetDrive(from, ownDrivePath, ticket.driveSha256);
  }

  if (warm.link !== null) {
    await writeGuestLink(deps.db, header.imp.id, warm.link);
  }

  if (headerWarm.vm !== null) {
    writeVmIdentity(deps.parts.storage.resolveImpPaths(header.imp.id), {
      ...headerWarm.vm,
      systemDrivePath: ownDrivePath,
    });
  }

  const tagged = await deps.artifacts.holdArtifact(warm.sleepId, {
    tag: buildSleepTag(header.imp.id),
  });

  if (tagged.kind === 'refused') {
    throw new ImpdError('CONFLICT', {
      message: `the memory could not become the imp's sleep memory: ${tagged.refusal.code}`,
    });
  }
}
