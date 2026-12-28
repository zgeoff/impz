import { join } from 'node:path';
import { parseDiskStage } from './parse-disk-stage';

export function buildDiskStages(directory: string, work: string) {
  const name = `op-${work}`;

  if (parseDiskStage(name, new Set()) !== 'replacement') {
    throw new Error(`invalid disk stage name ${name}`);
  }

  return { stage: join(directory, name), old: join(directory, `old-${work}`) };
}
