import type { DroppedStorage, OrphanStorage, StorageGc } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { LiveGuard } from '../../platform/db/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { KeptSecretFiles } from './kept-secret-files';
import { printSweep } from './print-sweep';
import type { OrphanLogging } from './print-sweep';
import { readLiveStorage } from './read-live-storage';
import type { StorageBackend } from './storage-backend';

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

  // runs once, in the backend's sweep, after its list and the live names and before its first
  // removal; the kept secret files go later without another check
  readonly guard?: LiveGuard;
}

export interface StorageGcService {
  readonly runGc: (options: ManualGcOptions) => Promise<StorageGc>;
  readonly runScheduled: () => Promise<void>;
}

export function createStorageGc(deps: StorageGcDeps): StorageGcService {
  const hourly: { lastKept: string | null } = { lastKept: null };

  const sweep = async (options: ManualGcOptions, isScheduled: boolean) => {
    const result = await deps.storage.dropUnnamed(
      () => readLiveStorage(deps.db, deps.publishingKeys),
      {
        isDryRun: options.isDryRun,
        isOrphans: options.isOrphans,
        beforeDrop: options.guard,
      },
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

  return {
    runGc: async (options) => {
      const result = await sweep(options, false);

      const isAsked = options.isSecretFiles === true || options.isRemoveSecretFiles === true;
      const secrets = isAsked ? removeSecretFiles(deps, options) : null;

      return {
        dryRun: options.isDryRun,
        dropped: [...result.dropped, ...(secrets?.dropped ?? [])],
        kept: [...result.kept, ...(secrets?.kept ?? [])],
      };
    },
    runScheduled: async () => {
      await sweep({ isDryRun: false, isOrphans: false }, true);
    },
  };
}

function removeSecretFiles(
  deps: Readonly<StorageGcDeps>,
  options: Readonly<ManualGcOptions>,
): { readonly dropped: DroppedStorage[]; readonly kept: OrphanStorage[] } {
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
