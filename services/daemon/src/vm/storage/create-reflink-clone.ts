import type { CommandRunner } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';
import { createDiskCommand } from './create-disk-command';

export async function createReflinkClone(
  source: string,
  target: string,
  run: CommandRunner,
): Promise<void> {
  // cp refuses --sparse beside --reflink=always, and the shared extents keep the holes anyway
  await runChecked(['cp', '--reflink=always', source, target], {}, createDiskCommand(run));
}
