import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { readImageInUse } from '../imp-import/read-image-in-use';
import { buildOfferedDigests } from './build-offered-digests';
import type { MoveHeader } from './move-header';
import { MoveHeaderRefusedError } from './move-header-refused-error';
import type { MoveReceiveProgress } from './move-receive-progress';
import { parseSetHeader } from './parse-set-header';
import { pickDiskRefusal } from './pick-disk-refusal';
import { readMoveDisk } from './read-move-disk';
import { requireHeaderFree } from './require-header-free';
import type { SetMoveReceiveParts } from './types';

interface CheckedSet {
  readonly header: MoveHeader;

  // the image that the header names, as this host holds it
  readonly imageName: string;
  readonly diskKey: string;
  readonly diskId: string;
}

// Checks the header of the set that was fetched, so it is the header whose artifacts this host
// holds: every check of a stream's header, the image, and the disk's size against the set's disk
// and the ticket. Throws a refusal that names the check that failed.
export async function requireSetHeader(
  deps: Readonly<{
    db: ImpDatabase;
    parts: Pick<SetMoveReceiveParts, 'imps' | 'now'>;
  }>,
  row: Readonly<MoveTicketRow>,
  progress: Readonly<MoveReceiveProgress>,
): Promise<CheckedSet> {
  const parsed = parseSetHeader(progress.annotations);

  if ('refusal' in parsed) {
    throw new MoveHeaderRefusedError('BAD_REQUEST', parsed.refusal);
  }

  const header = parsed.header;

  await requireHeaderFree({ db: deps.db, imps: deps.parts.imps }, row, header);

  const image = await readImageInUse(
    deps.db,
    buildOfferedDigests(header.image.digest, header.image.receivedDigest),
    deps.parts.now(),
  );

  if (image === undefined) {
    throw new MoveHeaderRefusedError('CONFLICT', `this host has no image ${header.image.digest}`);
  }

  const disk = await readMoveDisk(deps.db, progress.artifactIds);

  if (typeof disk === 'string') {
    throw new MoveHeaderRefusedError('BAD_REQUEST', disk);
  }

  const refusal = pickDiskRefusal(
    header.imp.diskBytes,
    disk.logicalBytes,
    row.disk_bytes ?? row.bytes,
  );

  if (refusal !== null) {
    throw new MoveHeaderRefusedError('BAD_REQUEST', refusal);
  }

  return {
    header,
    imageName: image.name,
    diskKey: disk.artifact.storageKey,
    diskId: disk.artifact.id,
  };
}
