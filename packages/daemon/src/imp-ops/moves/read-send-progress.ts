import type { ImpQueries } from '../../platform/db/open-database';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import type { ServedBlob } from '../artifact-sets/build-served-blobs';
import { OciIndexSchema } from '../artifact-sets/oci-index-schema';
import { readSetBlobs } from '../artifact-sets/read-set-blobs';

export interface SendProgress {
  // the blobs of the set's closure
  readonly closure: ReadonlyMap<string, ServedBlob>;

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

  const closure = await readSetBlobs(db, OciIndexSchema.parse(JSON.parse(stored.index_json)));

  const reads = await db
    .selectFrom('move_send_reads')
    .select('digest')
    .where('ticket_id', '=', ticket.id)
    .execute();

  return { closure, read: new Set(reads.map((row) => row.digest)) };
}
