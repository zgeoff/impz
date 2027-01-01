import type { DroppedStorage, OrphanStorage, StorageGc } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { printSweep } from '../../vm/storage/print-sweep';
import type { OrphanLogging } from '../../vm/storage/print-sweep';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { readLiveStorage } from './read-live-storage';
import type { KeptSecretFiles } from './types';

interface StorageGcDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'dropUnnamed'>;
  readonly publishingKeys: ReadonlySet<string>;
  readonly secretFiles?: KeptSecretFiles;
}

interface GcOptions {
  readonly isDryRun: boolean;
  readonly isOrphans: boolean;
}

interface ManualGcOptions extends GcOptions {
  readonly isSecretFiles?: boolean;
  readonly isRemoveSecretFiles?: boolean;
}

interface Swept {
  readonly dropped: readonly DroppedStorage[];
  readonly kept: readonly OrphanStorage[];
}

type CleanerName = NonNullable<StorageGc['failed']>[number]['name'];

export interface StorageGcService {
  // Cleans up the files and then the kept secret values. One that fails is named in the answer, and
  // the other still runs. Once `signal` is aborted it starts no cleaner, and throws.
  readonly runGc: (options: ManualGcOptions, signal?: AbortSignal) => Promise<StorageGc>;
  readonly runScheduled: () => Promise<void>;
}

export function createStorageGc(deps: StorageGcDeps): StorageGcService {
  const hourly: { lastKept: string | null } = { lastKept: null };

  // one at a time, the hourly ones too
  const turns = buildKeyedMutex();

  const sweep = async (options: ManualGcOptions, isScheduled: boolean) => {
    const result = await deps.storage.dropUnnamed(
      () => readLiveStorage(deps.db, deps.publishingKeys),
      { isDryRun: options.isDryRun, isOrphans: options.isOrphans },
    );

    if (!options.isDryRun) {
      const kept = JSON.stringify(result.kept.map((orphan) => orphan.location));
      const isChanged = kept !== hourly.lastKept;
      const scheduledLogging: OrphanLogging = isChanged ? 'each' : 'count';
      const logging = isScheduled ? scheduledLogging : 'none';

      if (isScheduled) {
        hourly.lastKept = kept;
      }

      printSweep(getImpdLogger('gc'), result, logging);
    }

    return result;
  };

  const runCleaners = async (
    options: ManualGcOptions,
    signal: AbortSignal | undefined,
  ): Promise<StorageGc> => {
    const swept: Swept[] = [];
    const failed: NonNullable<StorageGc['failed']>[number][] = [];

    const runCleaner = async (name: CleanerName, clean: () => Promise<Swept> | Swept) => {
      signal?.throwIfAborted();

      try {
        const cleaned = await clean();

        swept.push(cleaned);
      } catch (error) {
        const message = getErrorMessage(error);

        getImpdLogger('gc').error('could not clean up the {name}: {message}', { name, message });

        failed.push({ name, error: message });
      }
    };

    await runCleaner('files', () => sweep(options, false));

    if (options.isSecretFiles === true || options.isRemoveSecretFiles === true) {
      await runCleaner('secrets', () => removeSecretFiles(deps, options));
    }

    return {
      dryRun: options.isDryRun,
      dropped: swept.flatMap((each) => each.dropped),
      kept: swept.flatMap((each) => each.kept),
      ...(failed.length > 0 && { failed }),
    };
  };

  return {
    runGc: (options, signal) => turns.runExclusive('gc', () => runCleaners(options, signal)),
    runScheduled: () =>
      turns.runExclusive('gc', async () => {
        await sweep({ isDryRun: false, isOrphans: false }, true);
      }),
  };
}

function removeSecretFiles(
  deps: Readonly<StorageGcDeps>,
  options: Readonly<ManualGcOptions>,
): Swept {
  const kept = deps.secretFiles?.listKept() ?? [];

  if (!options.isOrphans || options.isRemoveSecretFiles !== true) {
    return {
      dropped: [],
      kept: kept.map((entry) => ({
        kind: 'secrets',
        id: entry.name,
        location: entry.path,
        bytes: entry.bytes,
        createdAt: entry.createdAt,
        snapshots: [],
        files: entry.files,
      })),
    };
  }

  if (!options.isDryRun) {
    for (const entry of kept) {
      deps.secretFiles?.removeKept(entry.name);
      getImpdLogger('gc').info('removed kept secret values {path}', { path: entry.path });
    }
  }

  return { dropped: kept.map((entry) => ({ kind: 'secrets', id: entry.name })), kept: [] };
}
