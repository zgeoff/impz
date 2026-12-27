import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import type { ImpDatabase } from '../../platform/db/open-database';
import { toCheckedStream } from '../../platform/process/to-checked-stream';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { readSetBlobs } from './read-set-blobs';

// A blob of a set, ready to stream: its body, which a read opens only once the request has passed
// every check.
interface SetBlob {
  readonly open: () => ReadableStream<Uint8Array>;
}

interface StoredIndex {
  readonly text: string;

  // `sha256:` and the hex of the text's hash
  readonly digest: string;
}

export interface SetReads {
  // The index of the set that a publish to `peer` stored, in the bytes it digests, with the digest
  // that the publish stored. Hashes nothing.
  readonly readIndex: (setName: string) => Promise<StoredIndex | undefined>;

  // The blob with this sha256 (hex), when the set's index names an artifact that serves it. Reads
  // the stored digests and hashes nothing.
  readonly readBlob: (setName: string, sha256Hex: string) => Promise<SetBlob | null>;
}

interface SetReadsDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openPart' | 'streams'>;
}

// What the signed routes serve of this host's own sets: only the blobs in an index's closure.
export function createSetReads(deps: Readonly<SetReadsDeps>): SetReads {
  const readIndex = async (setName: string): Promise<StoredIndex | undefined> => {
    const row = await deps.db
      .selectFrom('set_indexes')
      .select(['index_json', 'digest'])
      .where('name', '=', setName)
      .executeTakeFirst();

    return row === undefined ? undefined : { text: row.index_json, digest: row.digest };
  };

  return {
    readIndex,

    readBlob: async (setName, sha256Hex) => {
      const stored = await readIndex(setName);

      const index = stored === undefined ? null : OciIndexSchema.parse(JSON.parse(stored.text));
      const served = index === null ? null : await readSetBlobs(deps.db, index);
      const blob = served?.get(`sha256:${sha256Hex}`);

      if (blob === undefined) {
        return null;
      }

      const origin = blob.origin;

      if (origin.kind === 'text') {
        return { open: () => new Response(origin.text).body ?? new ReadableStream() };
      }

      if (origin.kind === 'stream') {
        const streams = deps.storage.streams;

        if (streams === undefined) {
          return null;
        }

        // each read runs the send again, and a send that fails ends the body with an error
        return { open: () => toCheckedStream(() => streams.openSend(origin.storageKey)) };
      }

      const path = await deps.storage.openPart(origin.storageKey, origin.part);

      return { open: () => Bun.file(path).stream() };
    },
  };
}
