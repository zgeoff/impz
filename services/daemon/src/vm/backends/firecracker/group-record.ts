import { renameSync, rmSync } from 'node:fs';
import { isRecord } from '@zgeoff/std';
import * as z from 'zod';
import { IMPD_USER } from '../../../platform/process/impd-user';
import { readOwnedFile, writeRegularFile } from '../../files/write-regular-file';
import type { ImpVmPaths } from '../../storage/vm-paths';

const GroupProcessSchema = z.object({
  pid: z.int(),

  // field 22 of /proc/<pid>/stat: the pid alone can come round again
  startTicks: z.int(),
});

export type GroupProcess = z.infer<typeof GroupProcessSchema>;

export interface ProcessSighting extends GroupProcess {
  readonly apiSocket: string;
}

// null for a counter that nothing could read yet
export const UsageStartSchema = z.object({
  throttledUsec: z.number().nullable(),
  rxBytes: z.number().nullable(),
  txBytes: z.number().nullable(),
});

// The processes of one imp's VM, in imps/<impId>/run/group.json. Each field fills in as it becomes
// known: the record exists before the first process does. It never leaves vm/.
const GroupRecordSchema = z.object({
  impId: z.string(),
  vmId: z.string(),
  jailUid: z.int().nullable(),
  vmm: GroupProcessSchema.nullable(),
  jailer: z.object({ id: z.string() }).nullable(),
  pageHandler: GroupProcessSchema.nullable(),
  apiSocket: z.string(),

  resuming: z.literal(true).optional(),
  stopped: z.literal(true).optional(),
  launchedAtMs: z.number().optional(),

  // how far the VM got along its steps: a record without it is one that an older impd started
  stage: z.enum(['launched', 'loaded', 'started', 'paused']).optional(),

  // what the counters of the imp's cgroup and tap held when impd began to count this VM's use
  usageStart: UsageStartSchema.optional(),
});

export type GroupRecord = z.infer<typeof GroupRecordSchema>;

type GroupPaths = Pick<ImpVmPaths, 'groupFile' | 'groupTempFile'>;

export function parseGroupRecord(text: string): GroupRecord | null {
  try {
    const parsed = GroupRecordSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// The run directory belongs to the jail's uid while a VM runs, so only a file that impd owns and
// that names this imp and its socket counts as a record.
export function readGroupRecord(
  paths: Pick<ImpVmPaths, 'groupFile' | 'impId' | 'apiSocket'>,
  strict = false,
): GroupRecord | null {
  try {
    const record = parseGroupRecord(readOwnedFile(paths.groupFile, IMPD_USER.uid));

    if (record?.impId === paths.impId && record.apiSocket === paths.apiSocket) {
      return record;
    }

    throw new Error(`Invalid VM group record at ${paths.groupFile}`);
  } catch (error) {
    if (strict && !(isRecord(error) && error['code'] === 'ENOENT')) {
      throw error;
    }

    return null;
  }
}

// The file appears whole or not at all: the rename replaces whatever stood at the old name.
export function writeGroupRecord(paths: Readonly<GroupPaths>, record: Readonly<GroupRecord>): void {
  writeRegularFile(paths.groupTempFile, `${JSON.stringify(record)}\n`);
  renameSync(paths.groupTempFile, paths.groupFile);
}

export function removeGroupRecord(paths: Readonly<GroupPaths>): void {
  rmSync(paths.groupFile, { force: true });
  rmSync(paths.groupTempFile, { force: true });
}

export function requireVmmPid(record: GroupRecord): number {
  if (record.vmm === null) {
    throw new Error(`group ${record.vmId} has no firecracker process`);
  }

  return record.vmm.pid;
}
