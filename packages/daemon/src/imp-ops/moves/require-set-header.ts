import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { GuestLink } from '../../platform/db/slot-lease';
import { readImageInUse } from '../imp-import/read-image-in-use';
import { buildOfferedDigests } from './build-offered-digests';
import type { MoveHeader } from './move-header';
import { MoveHeaderRefusedError } from './move-header-refused-error';
import type { MoveReceiveProgress } from './move-receive-progress';
import { parseSetHeader } from './parse-set-header';
import { pickDiskRefusal } from './pick-disk-refusal';
import { pickSetWarmRefusal } from './pick-set-warm-refusal';
import { readMoveDisk } from './read-move-disk';
import { readSetWarmFacts } from './read-set-warm-facts';
import type { SetWarmDeps } from './read-set-warm-facts';
import { requireHeaderFree } from './require-header-free';
import type { SetMoveReceiveParts } from './types';

interface CheckedSet {
  readonly header: MoveHeader;

  // what a warm header adds, as this host derived it from the artifacts it holds
  readonly warm?: {
    readonly link: GuestLink | null;
    readonly sleepId: string;
    readonly driveKey: string | undefined;
  };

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
    parts: Pick<
      SetMoveReceiveParts,
      'imps' | 'now' | 'config' | 'dataDir' | 'readIdentity' | 'readWarmHost' | 'storage'
    >;
  }>,
  row: Readonly<MoveTicketRow>,
  progress: Readonly<MoveReceiveProgress>,
): Promise<CheckedSet> {
  const parsed = parseSetHeader(progress.annotations, row.warm !== null);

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

  const disk = await readMoveDisk(
    { db: deps.db, storage: deps.parts.storage },
    progress.artifactIds,
  );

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

  const checked = {
    header,
    imageName: image.name,
    diskKey: disk.artifact.storageKey,
    diskId: disk.artifact.id,
  };

  if (header.warm === null) {
    return checked;
  }

  const warm = await requireSetWarm({ db: deps.db, ...deps.parts }, header.warm, row, progress);

  return { ...checked, warm };
}

// What the wake of a warm set needs of this host, or a refusal that names the check that failed
export async function requireSetWarm(
  deps: Readonly<SetWarmDeps>,
  warm: NonNullable<MoveHeader['warm']>,
  row: Readonly<MoveTicketRow>,
  progress: Readonly<MoveReceiveProgress>,
): Promise<NonNullable<CheckedSet['warm']>> {
  const read = await readSetWarmFacts(deps, row, warm, progress.artifactIds);

  const refusal = pickSetWarmRefusal(read.facts);

  if (refusal !== null || read.sleep === undefined) {
    throw new MoveHeaderRefusedError(
      refusal?.code ?? 'BAD_REQUEST',
      refusal?.message ?? 'the set holds no memory',
    );
  }

  return { link: read.link, sleepId: read.sleep.id, driveKey: read.drive?.storageKey };
}
