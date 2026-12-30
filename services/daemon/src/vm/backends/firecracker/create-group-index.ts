import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildImpPaths, buildTemplatesDir } from '../../storage/build-imp-paths';
import type { ImpPaths } from '../../storage/build-imp-paths';
import { BUILD_JAIL_ID } from '../../storage/constants';
import { readImpIds } from '../../storage/read-imp-ids';
import { buildImpVmPaths, buildVmPaths } from '../../storage/vm-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { readGroupRecord, removeGroupRecord, writeGroupRecord } from './group-record';
import type { GroupRecord, ProcessSighting } from './group-record';

type GroupPaths = Pick<ImpVmPaths, 'groupFile' | 'groupTempFile'>;

// The group records of the VMs on this host, found by the ID that a handle carries. A record that
// impd wrote is cached, so a reader of every VM each tick reads no file. A miss reads the imps'
// directories, which finds the VMs that an earlier impd run started.
export interface GroupIndex {
  // A process sighting authorizes memory readings alone.
  readonly replaceSightings: (found: ReadonlyMap<string, ProcessSighting>) => void;
  readonly readSighting: (vmID: string) => ProcessSighting | undefined;
  readonly findTemporaryID: (record: GroupRecord) => string | null;
  readonly listTemporaryIDs: (paths: ImpPaths) => readonly string[];

  readonly write: (paths: Readonly<GroupPaths>, record: Readonly<GroupRecord>) => void;

  // For a VM whose imp directory is gone, so no file can hold the record: only this run of impd
  // knows it, which is enough to stop the VM.
  readonly hold: (paths: Readonly<GroupPaths>, record: Readonly<GroupRecord>) => void;
  readonly list: () => readonly GroupRecord[];
  readonly readCurrent: (vmId: string) => GroupRecord | null;
  readonly read: (vmId: string) => GroupRecord | null;
  readonly remove: (paths: Readonly<GroupPaths>, expected?: Readonly<GroupRecord>) => void;
}

interface Entry {
  readonly record: GroupRecord;
  readonly groupFile: string;

  // held entries have no file, so a scan of the disk can't find them again
  readonly isHeld: boolean;
}

export function createGroupIndex(dataDir: string | null): GroupIndex {
  const entries = new Map<string, Entry>();
  let sightings: ReadonlyMap<string, ProcessSighting> = new Map();

  const scan = (): void => {
    if (dataDir === null) {
      return;
    }

    // the disk is the truth for every record a file holds, so one gone from it leaves the index
    for (const [id, entry] of entries) {
      if (!entry.isHeld) {
        entries.delete(id);
      }
    }

    const held = new Map([...entries].map(([id, entry]) => [entry.groupFile, id]));

    for (const paths of listGroupPaths(dataDir)) {
      const record = readGroupRecord(paths);

      if (record !== null) {
        const stale = held.get(paths.groupFile);

        if (stale !== undefined) {
          entries.delete(stale);
        }

        entries.set(record.vmId, { record, groupFile: paths.groupFile, isHeld: false });
      }
    }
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
    replaceSightings: (found) => {
      sightings = found;
    },
    readSighting: (vmID) => sightings.get(vmID),
    listTemporaryIDs: (paths) => {
      const apiSocket = buildImpVmPaths(paths).apiSocket;

      return [...sightings].filter(([, seen]) => seen.apiSocket === apiSocket).map(([id]) => id);
    },
    findTemporaryID: (record) => {
      for (const [id, seen] of sightings) {
        if (
          seen.pid === record.vmm?.pid &&
          seen.startTicks === record.vmm.startTicks &&
          seen.apiSocket === record.apiSocket
        ) {
          return id;
        }
      }

      return null;
    },
    write: (paths, record) => {
      writeGroupRecord(paths, record);
      cache(paths, record, false);
    },
    hold: (paths, record) => {
      cache(paths, record, true);
    },
    list: () => {
      scan();

      return [...entries.values()].map((entry) => entry.record);
    },
    read: (vmId) => {
      if (!entries.has(vmId)) {
        scan();
      }

      return entries.get(vmId)?.record ?? null;
    },
    readCurrent: (vmId) => {
      if (!entries.has(vmId)) {
        scan();
      }

      const entry = entries.get(vmId);

      if (entry === undefined || dataDir === null) {
        return entry?.record ?? null;
      }

      const record = readGroupRecord({
        groupFile: entry.groupFile,
        impId: entry.record.impId,
        apiSocket: entry.record.apiSocket,
      });

      if (record === null && entry.isHeld) {
        return entry.record;
      }

      return record?.vmId === vmId ? record : null;
    },
    remove: (paths, expected) => {
      if (expected !== undefined) {
        const current = readGroupRecord({ ...expected, groupFile: paths.groupFile });

        if (
          current !== null &&
          (current.vmId !== expected.vmId ||
            current.vmm?.pid !== expected.vmm?.pid ||
            current.vmm?.startTicks !== expected.vmm?.startTicks)
        ) {
          return;
        }
      }

      removeGroupRecord(paths);

      for (const [vmId, entry] of entries) {
        if (entry.groupFile === paths.groupFile) {
          entries.delete(vmId);
        }
      }
    },
  };
}

function* listGroupPaths(dataDir: string) {
  for (const impId of readImpIds(dataDir)) {
    yield buildImpVmPaths(buildImpPaths(dataDir, impId));
  }

  const templates = buildTemplatesDir(dataDir);

  try {
    for (const folder of readdirSync(templates, { withFileTypes: true })) {
      if (folder.isDirectory() && folder.name.startsWith('.build-')) {
        yield { ...buildVmPaths(join(templates, folder.name)), impId: BUILD_JAIL_ID };
      }
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
}
