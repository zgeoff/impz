import { statSync } from 'node:fs';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { writeToDiskAsync } from '../../platform/process/write-to-disk-async';
import { setupSnapshotFile } from '../backends/firecracker/create-jails';
import { buildSleepTag } from '../sleep/build-sleep-tag';
import type { SleepMemory, SleepMemoryRecord } from '../sleep/types';
import { VmIdentitySchema, writeVmIdentity } from '../sleep/vm-identity';
import type { ArtifactService } from '../storage/artifacts/types';
import type { ImpPaths } from '../storage/build-imp-paths';

interface NewImpMemoryDeps {
  readonly artifacts: Pick<ArtifactService, 'readTagged'>;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly findPaths: (impId: string) => ImpPaths;
}

const MIB = 1024 * 1024;

// The saved memory that a new imp starts asleep with, in place of a boot
export function createNewImpMemory(deps: Readonly<NewImpMemoryDeps>) {
  const requireRecord = async (impId: string): Promise<SleepMemoryRecord> => {
    const record = await deps.sleepMemory.read(impId);

    invariant(record !== null, `the memory that imp ${impId} starts with has no files`);

    return record;
  };

  return {
    probe: async (impId: string): Promise<boolean> => {
      const tagged = await deps.artifacts.readTagged(buildSleepTag(impId));

      return tagged !== undefined;
    },

    // Lets the imp's own VM read the memory, and gives the imp the `vm.json` of the guest in it, so
    // the imp's next sleep reads who that guest is. Safe to repeat.
    setUp: async (imp: Pick<ImpRecord, 'id' | 'jailUid'>): Promise<void> => {
      const record = await requireRecord(imp.id);

      const files = [record.vmstate, record.memFile];

      if (imp.jailUid !== null) {
        for (const file of files) {
          setupSnapshotFile(file, imp.jailUid);
        }

        await writeToDiskAsync(files);
      }

      const identity = VmIdentitySchema.safeParse({
        ...record.meta,
        bootReason: null,
        fallback: null,
      });

      if (identity.success) {
        writeVmIdentity(deps.findPaths(imp.id), identity.data);
      }
    },

    // what the event that the imp sleeps says of how its memory was written
    readDetail: async (impId: string) => {
      const record = await requireRecord(impId);

      const written = record.meta.written;
      const steps = written?.steps ?? {};

      return {
        ...(written !== undefined && { trigger: written.trigger }),
        durationMs: Object.values(steps).reduce((total, stepMs) => total + stepMs, 0),
        prepareMs: 0,
        steps,
        memFileMib: Math.round((statSync(record.memFile).blocks * 512) / MIB),
      };
    },
  };
}
