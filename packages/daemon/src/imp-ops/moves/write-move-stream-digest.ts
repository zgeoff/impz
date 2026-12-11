import type { ImpDatabase } from '../../platform/db/open-database';
import { toCheckedStream } from '../../platform/process/to-checked-stream';
import { addStreamDigest } from '../../vm/storage/artifacts/add-stream-digest';
import type { Artifact, ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface MoveStreamDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'streams'>;
  readonly artifacts: Pick<ArtifactService, 'waitForSeals'>;
}

// Runs one `zfs send` of a sealed move-disk's `@base`, hashing it as it goes, and records its
// digest and length beside the disk's. The seal comes first, since it writes the disk's digests.
// A stream longer than the bound that the receiver approved fails, and writes nothing.
export async function writeMoveStreamDigest(
  deps: Readonly<MoveStreamDeps>,
  artifact: Readonly<Pick<Artifact, 'id' | 'storageKey'>>,
  limitBytes: number,
  signal: AbortSignal,
): Promise<void> {
  const streams = deps.storage.streams;

  if (streams === undefined) {
    throw new Error(`this host sends no zfs-stream of ${artifact.id}`);
  }

  await deps.artifacts.waitForSeals([artifact.id], signal);

  const hasher = new Bun.CryptoHasher('sha256');

  const body = toCheckedStream(() => streams.openSend(artifact.storageKey));
  const counted = { bytes: 0 };

  for await (const chunk of body) {
    counted.bytes += chunk.byteLength;

    if (counted.bytes > limitBytes) {
      throw new Error(
        `the zfs-stream of ${artifact.id} runs past the ${String(limitBytes)} bytes the receiver approved`,
      );
    }

    hasher.update(chunk);
  }

  const row = await deps.db
    .selectFrom('artifacts')
    .select('part_digests')
    .where('id', '=', artifact.id)
    .executeTakeFirstOrThrow();

  if (row.part_digests === null) {
    throw new Error(`the sealed artifact ${artifact.id} records no part digests`);
  }

  const digests = addStreamDigest(row.part_digests, {
    digest: `sha256:${hasher.digest('hex')}`,
    sizeBytes: counted.bytes,
  });

  await deps.db
    .updateTable('artifacts')
    .set({ part_digests: digests })
    .where('id', '=', artifact.id)
    .execute();
}
