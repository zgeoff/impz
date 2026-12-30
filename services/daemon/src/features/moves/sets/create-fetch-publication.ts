import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { StorageBackend } from '../../../vm/storage/storage-backend';

interface FetchPublicationDeps {
  readonly db: ImpDatabase;
  readonly toStagePrefix: (operationId: string) => string;
  readonly isFetchableID: (id: string) => boolean;
  readonly storage: Pick<StorageBackend, 'readArtifactKeys' | 'renameArtifact' | 'streams'>;
}

type PublishedFile = Readonly<{ id: string; isStream: boolean }>;

export function createFetchPublication(deps: Readonly<FetchPublicationDeps>) {
  const storage = deps.storage;

  const probeStage = (
    prefix: string,
    keys: ReadonlySet<string>,
    file: PublishedFile,
  ): Promise<boolean> => {
    if (file.isStream) {
      invariant(storage.streams, 'A staged native stream needs a native storage backend.');

      return storage.streams.probeStaged(prefix, file.id);
    }

    return Promise.resolve(keys.has(`${prefix}${file.id}`));
  };

  return {
    readStagedFiles: async (operationId: string, files: readonly PublishedFile[]) => {
      const prefix = deps.toStagePrefix(operationId);

      const stored = await storage.readArtifactKeys(prefix);

      const keys = new Set(stored);

      const staged: PublishedFile[] = [];

      for (const file of files) {
        const hasStage = await probeStage(prefix, keys, file);

        if (hasStage) {
          staged.push(file);
        }
      }

      return staged;
    },
    publish: async (
      operationId: string,
      files: readonly PublishedFile[],
      publication: readonly PublishedFile[],
    ): Promise<void> => {
      if (files.length === 0) {
        return;
      }

      const prefix = deps.toStagePrefix(operationId);

      const stored = await storage.readArtifactKeys('');

      const keys = new Set(stored);
      const staged = new Set(publication.map((file) => file.id));

      for (const file of files) {
        if (!staged.has(file.id)) {
          throw new Error(`Cannot establish ownership of fetched files at ${file.id}.`);
        }

        if (keys.has(file.id)) {
          const hasStage = await probeStage(prefix, keys, file);

          if (hasStage) {
            throw new Error(`Files already exist at ${file.id}.`);
          }
        }

        if (file.isStream) {
          invariant(storage.streams, 'A staged native stream needs a native storage backend.');

          await storage.streams.commit(prefix, file.id);
        } else {
          await storage.renameArtifact(`${prefix}${file.id}`, file.id);
        }
      }
    },

    // This runs outside a transaction: a rename waits for a storage sweep, and a sweep waits for the
    // database. Files with no row stay this fetch's own, because another fetch of the ID finds them
    // at the key and refuses.
    undo: async (operationId: string, files: readonly PublishedFile[]): Promise<void> => {
      const prefix = deps.toStagePrefix(operationId);

      const stored = await storage.readArtifactKeys('');

      const keys = new Set(stored);

      for (const file of files.toReversed()) {
        if (!deps.isFetchableID(file.id)) {
          throw new Error(`Invalid fetch publication key ${file.id}.`);
        }

        const stageKey = `${prefix}${file.id}`;

        if (!keys.has(file.id) || keys.has(stageKey)) {
          continue;
        }

        const current = await deps.db
          .selectFrom('artifacts')
          .select('id')
          .where('storage_key', '=', file.id)
          .executeTakeFirst();

        if (current !== undefined) {
          continue;
        }

        // The journal recorded this stage before publication. Stage cleanup runs after this undo.
        const hasStage = await probeStage(prefix, keys, file);

        if (!hasStage) {
          // Keep evidence of the undo under the private prefix until the whole step is undone.
          await storage.renameArtifact(file.id, stageKey);
        }
      }
    },
  };
}
