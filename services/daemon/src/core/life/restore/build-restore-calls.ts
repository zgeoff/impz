import { rm } from 'node:fs/promises';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildImpDiskHolder } from '../../../platform/db/build-imp-disk-holder';
import { readDiskHeldArtifactIds } from '../../../platform/db/checkpoint-record';
import { buildSleepTag } from '../../../vm/sleep/build-sleep-tag';
import { readHeldArtifacts } from '../../../vm/storage/artifacts/read-held-artifacts';
import type { ArtifactService } from '../../../vm/storage/artifacts/types';
import type { DiskOperations } from '../../drivers/disk/types';
import type { FilesID } from '../../tables/types';
import type { BootDependencies, ChildVmOps } from '../boot/build-child-boot';
import { buildChildBoot } from '../boot/build-child-boot';
import type { RestoreCalls } from './create-restore-operation';

interface RestoreDependencies extends Pick<RestoreCalls, 'now' | 'startHooks'>, BootDependencies {
  readonly findPaths: (id: string) => { readonly snapshotDir: string };
  readonly disk: DiskOperations;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact' | 'readTagged'>;
}

export function buildRestoreCalls(
  context: RestoreDependencies,
  ops: ChildVmOps,
  prepareRestart: RestoreCalls['prepareRestart'],
): RestoreCalls {
  const artifacts = context.artifacts;

  return {
    db: context.db,
    startHooks: context.startHooks,
    disk: context.disk,
    now: context.now,
    prepareRestart,
    halt: ops.haltForRestore,
    ...buildChildBoot(context, ops),
    readUnusedMemory: async (id) => {
      const tagged = await artifacts.readTagged(buildSleepTag(id));

      if (tagged !== undefined) {
        const files = toTagged<FilesID>(tagged.storageKey);

        if (!(await context.disk.isMemoryUsed(files))) {
          return files;
        }
      }

      return null;
    },
    writeHolds: async (trx, id, needs) => {
      const holder = buildImpDiskHolder(id);

      if (needs !== null) {
        const held = await artifacts.holdArtifact(needs, { holder }, trx);

        invariant(held.kind === 'held', 'the restored disk needs its checkpoint');
      }

      for (const previous of await readDiskHeldArtifactIds(trx, id)) {
        if (previous !== needs) {
          await artifacts.releaseArtifact(previous, { holder }, trx);
        }
      }

      const tag = buildSleepTag(id);

      const tagged = await artifacts.readTagged(tag, trx);

      if (tagged !== undefined) {
        await artifacts.releaseArtifact(tagged.id, { tag }, trx);
      }

      for (const kind of ['sleep', 'boot-template'] as const) {
        for (const held of await readHeldArtifacts(trx, `imp:${id}`, kind)) {
          await artifacts.releaseArtifact(held.id, { holder: `imp:${id}` }, trx);
        }
      }
    },
    clearMemory: (id) => rm(context.findPaths(id).snapshotDir, { recursive: true, force: true }),
  };
}
