import { readdirSync } from 'node:fs';
import { buildImpPaths, buildImpsDir } from '../../storage/build-imp-paths';
import { buildImpVmPaths } from '../../storage/vm-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { readGroupRecord, removeGroupRecord, writeGroupRecord } from './group-record';
import type { GroupRecord } from './group-record';

type GroupPaths = Pick<ImpVmPaths, 'groupFile' | 'groupTempFile'>;

// The group records of the VMs on this host, found by the ID that a handle carries. A record that
// impd wrote is cached, so a reader of every VM each tick reads no file. A miss reads the imps'
// directories, which finds the VMs that an earlier impd run started.
export interface GroupIndex {
  readonly write: (paths: Readonly<GroupPaths>, record: Readonly<GroupRecord>) => void;

  // For a VM whose imp directory is gone, so no file can hold the record: only this run of impd
  // knows it, which is enough to stop the VM.
  readonly hold: (paths: Readonly<GroupPaths>, record: Readonly<GroupRecord>) => void;
  readonly read: (vmId: string) => GroupRecord | null;
  readonly remove: (paths: Readonly<GroupPaths>) => void;
}

interface Entry {
  readonly record: GroupRecord;
  readonly groupFile: string;

  // held entries have no file, so a scan of the disk can't find them again
  readonly isHeld: boolean;
}

export function createGroupIndex(dataDir: string | null): GroupIndex {
  const entries = new Map<string, Entry>();

  const scan = (vmId: string): GroupRecord | null => {
    if (dataDir === null) {
      return null;
    }

    // the disk is the truth for every record a file holds, so one gone from it leaves the index
    for (const [id, entry] of entries) {
      if (!entry.isHeld) {
        entries.delete(id);
      }
    }

    for (const impId of listImpIds(dataDir)) {
      const paths = buildImpVmPaths(buildImpPaths(dataDir, impId));
      const record = readGroupRecord(paths);

      if (record !== null) {
        entries.set(record.vmId, { record, groupFile: paths.groupFile, isHeld: false });
      }
    }

    return entries.get(vmId)?.record ?? null;
  };

  const cache = (
    paths: Readonly<GroupPaths>,
    record: Readonly<GroupRecord>,
    isHeld: boolean,
  ): void => {
    for (const [vmId, entry] of entries) {
      if (entry.groupFile === paths.groupFile) {
        entries.delete(vmId);
      }
    }

    entries.set(record.vmId, { record, groupFile: paths.groupFile, isHeld });
  };

  return {
    write: (paths, record) => {
      writeGroupRecord(paths, record);
      cache(paths, record, false);
    },
    hold: (paths, record) => {
      cache(paths, record, true);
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
