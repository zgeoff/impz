import { rm } from 'node:fs/promises';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildImpDiskHolder } from '../../files/artifacts/build-imp-disk-holder';
import { readHeldArtifacts } from '../../files/artifacts/read-held-artifacts';
import { buildSleepTag } from '../../files/build-sleep-tag';
import type { FilesID } from '../../tables/types';
import type { ChildVmOps } from '../boot/build-child-boot';
import { buildChildBoot } from '../boot/build-child-boot';
import type { RestoreCalls } from './create-restore-operation';
import { readDiskHeldArtifactIds } from './read-disk-held-artifact-ids';
import type { RestoreDependencies } from './types';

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
