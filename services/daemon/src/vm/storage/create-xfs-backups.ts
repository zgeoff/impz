import { copyFileSync, existsSync, linkSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BACKUP_TREE, buildBackupPaths } from './build-imp-paths';
import type { StorageBackend } from './storage-backend';

interface XfsBackupContext {
  readonly dataDir: string;
  readonly resolveKeyFile: (key: string) => string;
  readonly resolveKeyDirectory: (key: string) => string;
}

export function createXfsBackups(ctx: XfsBackupContext): Pick<StorageBackend, 'openBackupTree'> {
  const backup = buildBackupPaths(ctx.dataDir);

  const removeTree = (): void => {
    rmSync(join(backup.tree, 'imps'), { recursive: true, force: true });
    rmSync(join(backup.tree, 'images'), { recursive: true, force: true });
  };

  const link = (key: string, path: string): boolean => {
    const source = ctx.resolveKeyFile(key);

    if (!existsSync(source)) {
      return false;
    }

    const target = join(backup.tree, path);

    mkdirSync(dirname(target), { recursive: true });
    linkSync(source, target);

    return true;
  };

  return {
    openBackupTree: async (request) => {
      const impIds = new Set<string>();
      const checkpointIds = new Set<string>();
      const imageDigests = new Set<string>();

      let closed = false;

      const close = (): Promise<void> => {
        if (!closed) {
          removeTree();

          closed = true;
        }

        return Promise.resolve();
      };

      removeTree();

      try {
        for (const imp of request.imps) {
          if (!link(imp.key, BACKUP_TREE.buildDisk(imp.impId))) {
            continue;
          }

          impIds.add(imp.impId);

          for (const checkpoint of imp.checkpoints) {
            if (link(checkpoint.key, BACKUP_TREE.buildCheckpointDisk(imp.impId, checkpoint.id))) {
              checkpointIds.add(checkpoint.id);
            }
          }
        }

        for (const image of request.images) {
          const directory = BACKUP_TREE.buildImageDir(image.digest);

          if (!imageDigests.has(image.digest) && link(image.key, join(directory, 'rootfs.ext4'))) {
            const config = join(ctx.resolveKeyDirectory(image.key), 'config.json');

            // a template has none
            if (existsSync(config)) {
              copyFileSync(config, join(backup.tree, directory, 'config.json'));
            }

            imageDigests.add(image.digest);
          }
        }

        return { impIds, checkpointIds, imageDigests, close };
      } catch (error) {
        await close();

        throw error;
      }
    },
  };
}
