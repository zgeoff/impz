import { readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '@zgeoff/std';
import * as z from 'zod';
import { readRegularFile, writeRegularFile } from '../../files/write-regular-file';
import { buildTemplatesDir } from '../../storage/build-imp-paths';
import { BUILD_JAIL_ID } from '../../storage/constants';
import { buildVmPaths } from '../../storage/vm-paths';
import { readGroupRecord } from './group-record';
import type { GroupProcess } from './group-record';
import { readPidFile } from './start-firecracker';

export const TEMPLATE_WORK = {
  list: listTemplateWork,
  readIntent: readTemplateBuildIntent,
  writeIntent: writeTemplateBuildIntent,
  readLaunch: readTemplateLaunch,
} as const;

function listTemplateWork(dataDir: string) {
  const root = buildTemplatesDir(dataDir);

  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.name.startsWith('.') && entry.isDirectory())
      .map((entry) => readTemplateWork(join(root, entry.name), entry.name));
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

function readTemplateWork(work: string, name: string) {
  const intent = readTemplateBuildIntent(work);
  const isBuild = name.startsWith('.build-');
  const launch = isBuild ? readTemplateLaunch(work) : null;
  const processes = launch?.processes ?? [];

  if (intent?.pid !== undefined && !processes.some((process) => process.pid === intent.pid)) {
    processes.push({ pid: intent.pid, startTicks: 0 });
  }

  return {
    work,
    name,
    apiSocket: buildVmPaths(work).apiSocket,
    intent,
    isBuild,
    group: launch?.group ?? null,
    launchUnreadable: launch?.launchUnreadable ?? false,
    processes,
  };
}

const FILE_NAME = 'build-vm.json';

const BuildIntentSchema = z.object({
  vmID: z.string().min(1),
  memoryMib: z.number().int().positive(),
  poolMib: z.number().int().nonnegative(),
  pid: z.number().int().positive().optional(),
});

type BuildIntent = z.infer<typeof BuildIntentSchema>;

function readTemplateBuildIntent(work: string): BuildIntent | null {
  try {
    const text = readRegularFile(join(work, FILE_NAME));

    return BuildIntentSchema.parse(JSON.parse(text));
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') {
      return null;
    }

    throw error;
  }
}

function readTemplateLaunch(work: string) {
  const paths = buildVmPaths(work);
  let launchUnreadable = false;

  const read = <T>(readRecord: () => T): T | null => {
    try {
      return readRecord();
    } catch {
      launchUnreadable = true;

      return null;
    }
  };

  const group = read(() => readGroupRecord({ ...paths, impId: BUILD_JAIL_ID }, true));
  const pid = read(() => readPidFile(paths.pidFile, true));

  const processes = new Map<number, GroupProcess>();

  for (const process of [group?.vmm, group?.pageHandler]) {
    if (process) {
      processes.set(process.pid, process);
    }
  }

  // The predecessor wrote the PID file and the group before it released the launch pipe.
  if (pid !== null && !processes.has(pid)) {
    processes.set(pid, { pid, startTicks: 0 });
  }

  return { group, launchUnreadable, processes: [...processes.values()] };
}

function writeTemplateBuildIntent(work: string, intent: BuildIntent): void {
  const path = join(work, FILE_NAME);
  const pending = `${path}.new`;

  writeRegularFile(pending, JSON.stringify(intent));
  renameSync(pending, path);
}
