import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { SnapshotType } from '../backends/firecracker/firecracker-client';
import type { SnapshotPaths } from '../storage/build-imp-paths';

type TypeTarget = Pick<SnapshotPaths, 'snapshotDir'>;

// The type of the snapshot that the sleep writes, kept beside its files. The step that makes the
// base decides it and the step that writes the snapshot needs it, and a restart that cuts the pause
// between the two leaves the second step to a process that never saw the first.
export const snapshotTypeFile = {
  buildPath: (target: TypeTarget): string => `${target.snapshotDir}/mem.type.new`,
  write: (target: TypeTarget, type: SnapshotType): void => {
    mkdirSync(target.snapshotDir, { recursive: true });
    writeFileSync(snapshotTypeFile.buildPath(target), type);
  },
  read: (target: TypeTarget): SnapshotType | null => {
    try {
      const type = readFileSync(snapshotTypeFile.buildPath(target), 'utf8');

      return type === 'Full' || type === 'Diff' ? type : null;
    } catch {
      return null;
    }
  },
  remove: (target: TypeTarget): void => {
    rmSync(snapshotTypeFile.buildPath(target), { force: true });
  },
};
