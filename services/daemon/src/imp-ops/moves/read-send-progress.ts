import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import type { ImpQueries } from '../../platform/db/open-database';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import type { ServedBlob } from '../artifact-sets/build-served-blobs';
import { readServedBlobs } from '../artifact-sets/read-served-blobs';
import { readSetArtifacts } from '../artifact-sets/read-set-blobs';

export interface SendProgress {
  // the blobs of the set's closure
  readonly closure: ReadonlyMap<string, ServedBlob>;

  // the part digests of each artifact of the set, shared digests included in every artifact
  readonly artifactParts: readonly ReadonlySet<string>[];

  // the digests that the receiver read to their end
  readonly read: ReadonlySet<string>;
}

// What the receiver of a ticket has read of its set so far, or null when the set is gone
export async function readSendProgress(
  db: ImpQueries,
  ticket: Readonly<SendTicketRecord>,
): Promise<SendProgress | null> {
  const stored = await db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', ticket.set_name)
    .executeTakeFirst();

  if (stored === undefined) {
    return null;
  }

  const rows = await readSetArtifacts(db, OciIndexSchema.parse(JSON.parse(stored.index_json)));
  const closure = await readServedBlobs(db, rows);

  const artifactParts = await Promise.all(
    rows.map(async (row) => {
      const served = await readServedBlobs(db, [row]);

      return new Set(
        [...served.values()]
          .filter((blob) => blob.origin.kind === 'part')
          .map((blob) => blob.digest),
      );
    }),
  );

  const reads = await db
    .selectFrom('move_send_reads')
    .select('digest')
    .where('ticket_id', '=', ticket.id)
    .execute();

  return { closure, artifactParts, read: new Set(reads.map((row) => row.digest)) };
}
