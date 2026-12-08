import type { ImpDatabase } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { OciIndexSchema } from './oci-index-schema';
import { readSetBlobs } from './read-set-blobs';

// A blob of a set, ready to stream: its body, which a read opens only once the request has passed
// every check.
export interface SetBlob {
  readonly open: () => ReadableStream<Uint8Array>;
}

export interface SetReads {
  // the index of the set that a publish to `peer` stored, in the bytes it digests
  readonly readIndexText: (setName: string) => Promise<string | undefined>;

  // The blob with this sha256 (hex), when the set's index names an artifact that serves it. Reads
  // the stored digests and hashes nothing.
  readonly readBlob: (setName: string, sha256Hex: string) => Promise<SetBlob | undefined>;
}

interface SetReadsDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openPart'>;
}

// What the signed routes serve of this host's own sets: only the blobs in an index's closure.
export function createSetReads(deps: Readonly<SetReadsDeps>): SetReads {
  const readIndexText = async (setName: string): Promise<string | undefined> => {
    const row = await deps.db
      .selectFrom('set_indexes')
      .select('index_json')
      .where('name', '=', setName)
      .executeTakeFirst();

    return row?.index_json;
  };

  return {
    readIndexText,

    readBlob: async (setName, sha256Hex) => {
      const text = await readIndexText(setName);

      const index = text === undefined ? null : OciIndexSchema.parse(JSON.parse(text));
      const served = index === null ? null : await readSetBlobs(deps.db, index);
      const blob = served?.get(`sha256:${sha256Hex}`);

      if (blob === undefined) {
        return;
      }

      const origin = blob.origin;

      if (origin.kind === 'text') {
        return { open: () => new Response(origin.text).body ?? new ReadableStream() };
      }

      const path = await deps.storage.openPart(origin.storageKey, origin.part);

      return { open: () => Bun.file(path).stream() };
    },
  };
}
