import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { BACKUP_TREE, buildBackupPaths, toDigestHex } from '../build-imp-paths';
import type { StorageBackend } from '../storage-backend';
import type { ZfsKeys } from './create-zfs-keys';
import { parseZfsMounts } from './zfs-commands';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsBackupContext {
  readonly zfs: ZfsCommands;
  readonly dataDir: string;
  readonly datasets: { readonly staging: string };
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly readMounts: () => string;
  readonly setupMount: (name: string, directory: string, isReadOnly?: boolean) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly startReclaim: () => void;
  readonly keys: Pick<ZfsKeys, 'ensureBases' | 'resolveSnapshot'>;
}

export function createZfsBackups(ctx: ZfsBackupContext): Pick<StorageBackend, 'openBackupTree'> {
  const pending = new Set<{ readonly name: string; readonly directory: string }>();

  const removePending = async (): Promise<void> => {
    for (const clone of pending) {
      await ctx.removeMount(clone.directory);

      try {
        await ctx.zfs.destroy(clone.name);
      } catch (error) {
        const remaining = await ctx.zfs.listIfPresent(clone.name);

        if (remaining.length > 0) {
          throw error;
        }
      }

      pending.delete(clone);
    }
  };

  return {
    openBackupTree: async (request) => {
      const tree = buildBackupPaths(ctx.dataDir).tree;
      const clones: { name: string; directory: string }[] = [];

      const impIds = new Set<string>();
      const checkpointIds = new Set<string>();
      const imageDigests = new Set<string>();

      const removeClones = async () => {
        await ctx.runSerial(async () => {
          for (const clone of clones.splice(0)) {
            pending.add(clone);
          }

          await removePending();
        });

        ctx.startReclaim();
      };

      // a key that names no snapshot, or one that no longer exists, is left out of the tree
      const readSnapshot = (entries: readonly ZfsEntry[], key: string): ZfsEntry | undefined => {
        try {
          const name = ctx.keys.resolveSnapshot(entries, key);

          return entries.find((entry) => entry.name === name);
        } catch {
          return undefined;
        }
      };

      const createTreeClones = async () => {
        await removePending();

        await ctx.keys.ensureBases([
          ...request.images.map((image) => image.key),
          ...request.imps.map((imp) => imp.key),
          ...request.imps.flatMap((imp) => imp.checkpoints.map((checkpoint) => checkpoint.key)),
        ]);

        const mounted = [...parseZfsMounts(ctx.readMounts()).keys()].find((directory) =>
          directory.startsWith(`${tree}/`),
        );

        if (mounted !== undefined) {
          throw new Error(`zfs: ${mounted} in the backup tree is still mounted`);
        }

        rmSync(join(tree, 'imps'), { recursive: true, force: true });
        rmSync(join(tree, 'images'), { recursive: true, force: true });

        const entries = await ctx.listAll();

        const createTreeClone = async (snapshot: string, name: string, relativeDir: string) => {
          if (entries.some((entry) => entry.name === name)) {
            throw new Error(`zfs: backup projection ${name} already exists`);
          }

          const directory = join(tree, relativeDir);

          // The clone can reach ZFS even if the command loses its reply.
          clones.push({ name, directory });

          await ctx.zfs.clone(snapshot, name, { readonly: 'on' });
          await ctx.setupMount(name, directory, true);
        };

        for (const imp of request.imps) {
          const copy = readSnapshot(entries, imp.key);

          if (copy === undefined || copy.deferDestroy) {
            continue;
          }

          const diskDir = dirname(BACKUP_TREE.buildDisk(imp.impId));

          await createTreeClone(copy.name, `${ctx.datasets.staging}/bk-${imp.impId}`, diskDir);

          impIds.add(imp.impId);

          for (const checkpoint of imp.checkpoints) {
            const snapshot = readSnapshot(entries, checkpoint.key);

            if (snapshot === undefined || snapshot.deferDestroy) {
              continue;
            }

            const checkpointDir = dirname(
              BACKUP_TREE.buildCheckpointDisk(imp.impId, checkpoint.id),
            );

            // two imps can hold one checkpoint, and each folder of the tree mounts a clone of its own
            await createTreeClone(
              snapshot.name,
              `${ctx.datasets.staging}/bkc-${imp.impId}-${checkpoint.id}`,
              checkpointDir,
            );

            checkpointIds.add(checkpoint.id);
          }
        }

        for (const image of request.images) {
          // two names of one image share its files, and a clone is made once
          const base = imageDigests.has(image.digest)
            ? undefined
            : readSnapshot(entries, image.key);

          if (base === undefined || base.deferDestroy) {
            continue;
          }

          const name = `${ctx.datasets.staging}/bki-${toDigestHex(image.digest)}`;

          await createTreeClone(base.name, name, BACKUP_TREE.buildImageDir(image.digest));

          imageDigests.add(image.digest);
        }
      };

      try {
        await ctx.runSerial(createTreeClones);
      } catch (error) {
        await removeClones().catch((closeError: unknown) => {
          getImpdLogger('zfs').warning('could not close the backup tree: {error}', {
            error: getErrorMessage(closeError),
          });
        });

        throw error;
      }

      return { impIds, checkpointIds, imageDigests, close: removeClones };
    },
  };
}
