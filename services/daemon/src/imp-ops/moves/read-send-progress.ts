import { ZodError } from 'zod';
import { readSendIndex } from '../../features/moves/read-send-index';
import type { ServedBlob } from '../../features/moves/sets/build-served-blobs';
import { readServedBlobs } from '../../features/moves/sets/read-served-blobs';
import { readSetArtifacts } from '../../features/moves/sets/read-set-blobs';
import type { ImpQueries } from '../../platform/db/open-database';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';

export interface SendProgress {
  readonly annotations: Readonly<Record<string, string>>;
  readonly indexDigest: string;

  // the index and the blobs of the set's closure
  readonly closure: ReadonlyMap<string, ServedBlob>;

  // the part digests of each artifact of the set, shared digests included in every artifact
  readonly artifactParts: readonly ReadonlySet<string>[];

  // the digests that the receiver read to their end
  readonly read: ReadonlySet<string>;
}

// What the receiver of a ticket has read of its set so far, or null when the published set cannot account for its reads
export async function readSendProgress(
  db: ImpQueries,
  ticket: Readonly<SendTicketRecord>,
): Promise<SendProgress | null> {
  try {
    return await readPublishedProgress(db, ticket);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) {
      return null;
    }

    throw error;
  }
}

async function readPublishedProgress(
  db: ImpQueries,
  ticket: Readonly<SendTicketRecord>,
): Promise<SendProgress | null> {
  const stored = await readSendIndex(db, ticket);

  if (stored === null) {
    return null;
  }

  const rows = await readSetArtifacts(db, stored.index);
  const closure = await readServedBlobs(db, rows);

  closure.set(stored.digest, {
    digest: stored.digest,
    mediaType: stored.index.mediaType,
    sizeBytes: Buffer.byteLength(stored.text),
    origin: { kind: 'text', text: stored.text },
  });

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

  if (
    reads.some((row) => !closure.has(row.digest)) ||
    stored.index.manifests.some((manifest) => !closure.has(manifest.digest))
  ) {
    return null;
  }

  return {
    annotations: stored.index.annotations,
    indexDigest: stored.digest,
    closure,
    artifactParts,
    read: new Set(reads.map((row) => row.digest)),
  };
}
