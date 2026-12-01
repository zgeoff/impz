import { readdirSync } from 'node:fs';
import { buildImpPaths, buildImpsDir } from '../storage/build-imp-paths';
import type { ImpPaths } from '../storage/build-imp-paths';
import { readGroupRecord, removeGroupRecord, writeGroupRecord } from './group-record';
import type { GroupRecord } from './group-record';

type GroupPaths = Pick<ImpPaths, 'groupFile' | 'groupTempFile'>;

// The group records of the VMs on this host, found by the ID that a handle carries. A record that
// impd wrote is cached, so a reader of every VM each tick reads no file. A miss reads the imps'
// directories, which finds the VMs that an earlier impd run started.
export interface GroupIndex {
  readonly write: (paths: Readonly<GroupPaths>, record: Readonly<GroupRecord>) => void;
  readonly read: (vmId: string) => GroupRecord | null;
  readonly remove: (paths: Readonly<GroupPaths>) => void;
}

interface Entry {
  readonly record: GroupRecord;
  readonly groupFile: string;
}

export function createGroupIndex(dataDir: string | null): GroupIndex {
  const entries = new Map<string, Entry>();

  const scan = (vmId: string): GroupRecord | null => {
    if (dataDir === null) {
      return null;
    }

    for (const impId of listImpIds(dataDir)) {
      const paths = buildImpPaths(dataDir, impId);
      const record = readGroupRecord(paths);

      // a record that names another imp was copied there, and is no VM of this one
      if (record !== null && record.impId === impId) {
        entries.set(record.vmId, { record, groupFile: paths.groupFile });
      }
    }

    return entries.get(vmId)?.record ?? null;
  };

  return {
    write: (paths, record) => {
      writeGroupRecord(paths, record);

      for (const [vmId, entry] of entries) {
        if (entry.groupFile === paths.groupFile) {
          entries.delete(vmId);
        }
      }

      entries.set(record.vmId, { record, groupFile: paths.groupFile });
    },
    read: (vmId) => entries.get(vmId)?.record ?? scan(vmId),
    remove: (paths) => {
      removeGroupRecord(paths);

      for (const [vmId, entry] of entries) {
        if (entry.groupFile === paths.groupFile) {
          entries.delete(vmId);
        }
      }
    },
  };
}

function listImpIds(dataDir: string): string[] {
  try {
    return readdirSync(buildImpsDir(dataDir));
  } catch {
    return [];
  }
}
