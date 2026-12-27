import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import { toSha256Digest } from '../../features/moves/sets/to-sha256-digest';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { ArtifactSetError } from './artifact-set-error';
import { buildIndexText } from './build-index-text';
import { readServedBlobs } from './read-served-blobs';
import { removeSetHolds } from './remove-set-holds';
import { toStreamForm } from './to-stream-form';
import type { ArtifactRepository, BlobDescriptor } from './types';

interface LocalPeerRepositoryDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
}

// This host's own store as the `peer` repository of a publish: a peer reads it through the signed
// routes, so nothing is uploaded. A blob is here when an artifact of this host serves its digest,
// and the index goes into `set_indexes`, under the holder that keeps the set's artifacts.
export function createLocalPeerRepository(
  deps: Readonly<LocalPeerRepositoryDeps>,
): ArtifactRepository {
  const probeServed = async (blob: Readonly<BlobDescriptor>): Promise<boolean> => {
    const rows = await deps.db
      .selectFrom('artifacts')
      .selectAll()
      .where('state', '=', 'ready')
      .where('digest', 'is not', null)
      .where('part_digests', 'is not', null)
      .execute();

    // a move-disk with a recorded stream serves its `zfs-stream` form too
    const forms = rows.flatMap((row) => {
      const stream = toStreamForm(row);

      return stream === null ? [row] : [row, stream];
    });

    const served = await readServedBlobs(deps.db, forms);

    return served.get(blob.digest)?.sizeBytes === blob.sizeBytes;
  };

  return {
    kind: 'peer',

    hasBlob: probeServed,

    putBlob: async (blob, body) => {
      await body.cancel();

      if (!(await probeServed(blob))) {
        throw new ArtifactSetError(
          'BLOB_MISSING',
          `no artifact of this host serves blob ${blob.digest}`,
        );
      }
    },

    openBlob: () =>
      Promise.reject(
        new Error('a host serves its own blobs through the move routes, never to itself'),
      ),

    putIndex: async (name, index, _signal, holder) => {
      const text = buildIndexText(index);

      await withImpTransaction(deps.db, async (trx) => {
        const previous = await trx
          .selectFrom('set_indexes')
          .select(['name', 'index_json', 'holder'])
          .where('name', '=', name)
          .executeTakeFirst();

        // the name keeps one holder, so the old one goes: a release finds no other
        if (previous !== undefined && previous.holder !== holder) {
          await removeSetHolds(trx, previous);
        }

        await trx
          .insertInto('set_indexes')
          .values({
            name,
            index_json: text,
            digest: toSha256Digest(text),
            holder,
            created_at: deps.now(),
          })
          .onConflict((conflict) =>
            conflict.column('name').doUpdateSet({
              index_json: text,
              digest: toSha256Digest(text),
              holder,
            }),
          )
          .execute();
      });
    },

    readIndex: async (name) => {
      const row = await deps.db
        .selectFrom('set_indexes')
        .select('index_json')
        .where('name', '=', name)
        .executeTakeFirst();

      return row === undefined ? undefined : OciIndexSchema.parse(JSON.parse(row.index_json));
    },
  };
}
