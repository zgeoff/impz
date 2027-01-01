import { existsSync, statSync } from 'node:fs';
import type { ImpPaths } from '../build-imp-paths';
import { parseStorageKey } from '../parse-storage-key';
import type { StorageBackend } from '../storage-backend';
import { CHECKPOINT_SNAPSHOT, getSnapshotId } from './zfs-commands';
import type { ZfsCommands } from './zfs-commands';

interface ZfsUsageContext {
  readonly zfs: ZfsCommands;
  readonly root: string;
  readonly datasets: { readonly retired: string };
  readonly buildDiskName: (impId: string) => string;
  readonly resolveImpPaths: (impId: string) => ImpPaths;
  readonly buildArtifactName: (key: string) => string;
}

export function createZfsUsage(ctx: ZfsUsageContext): Pick<StorageBackend, 'measureUsage'> {
  return {
    measureUsage: async (imps) => {
      const space = await ctx.zfs.listSpace(ctx.root);

      const byName = new Map(space.map((entry) => [entry.name, entry]));

      // the imps that hold a checkpoint on each dataset
      const holders = new Map<string, Set<string>>();

      for (const entry of space.filter((each) => CHECKPOINT_SNAPSHOT.test(each.name))) {
        const dataset = getDatasetName(entry.name);
        const id = getSnapshotId(entry.name);
        const held = imps.filter((imp) => imp.checkpointIds.includes(id));

        holders.set(
          dataset,
          new Set([...(holders.get(dataset) ?? []), ...held.map((imp) => imp.impId)]),
        );
      }

      const isHeldByOthers = (dataset: string, impID: string) =>
        [...(holders.get(dataset) ?? [])].some((holder) => holder !== impID);

      const report = new Map(
        imps.map((imp) => {
          const disk = ctx.buildDiskName(imp.impId);

          const checkpointIds = new Set(imp.checkpointIds);

          // A restore leaves the imp's older checkpoints on a retired dataset, whose whole `used`
          // goes with them.
          const retiredSnapshots = space.filter(
            (entry) =>
              entry.name.startsWith(`${ctx.datasets.retired}/`) &&
              CHECKPOINT_SNAPSHOT.test(entry.name) &&
              checkpointIds.has(getSnapshotId(entry.name)),
          );

          const retiredNames = new Set(retiredSnapshots.map((entry) => getDatasetName(entry.name)));

          const snapshots = [
            ...space.filter((entry) => entry.name.startsWith(`${disk}@`)),
            ...retiredSnapshots,
          ];

          const found = byName.get(disk);

          const usage = {
            exclusiveBytes:
              (found?.used ?? 0) +
              [...retiredNames].reduce((sum, name) => sum + (byName.get(name)?.used ?? 0), 0) +
              readAllocatedBytes(ctx.resolveImpPaths(imp.impId).memFile) +
              imp.sleepKeys
                .filter((key) => parseStorageKey(key).kind === 'artifact')
                .reduce((sum, key) => sum + (byName.get(ctx.buildArtifactName(key))?.used ?? 0), 0),
            sharedBytes: Math.max(0, (found?.referenced ?? 0) - (found?.usedByDataset ?? 0)),

            // A fork's ZFS clone, or a checkpoint that another imp holds on the same dataset, keeps
            // blocks that a destroy would otherwise free.
            isUpperBound:
              snapshots.some((entry) => entry.clones.some((clone) => clone !== disk)) ||
              [disk, ...retiredNames].some((dataset) => isHeldByOthers(dataset, imp.impId)),
          };

          return [imp.impId, usage];
        }),
      );

      return { imps: report, isPartial: false };
    },
  };
}

function getDatasetName(snapshot: string): string {
  return snapshot.split('@')[0] ?? '';
}

function readAllocatedBytes(path: string): number {
  return existsSync(path) ? statSync(path).blocks * 512 : 0;
}
