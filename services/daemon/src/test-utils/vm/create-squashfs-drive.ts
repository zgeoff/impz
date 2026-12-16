import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '../../platform/process/run-checked';
import { buildMockELFHeader } from './build-mock-elf-header';

export interface SquashfsDriveOptions {
  readonly directory: string;

  // the e_machine of the /imp-agent in the drive, or null for a drive with no agent
  readonly machine: number | null;
}

// A real SquashFS drive, made by mksquashfs, that holds an agent with the given machine.
export async function createSquashfsDrive(
  options: Readonly<SquashfsDriveOptions>,
): Promise<string> {
  const tree = join(options.directory, 'drive-tree');
  const drive = join(options.directory, 'drive.squashfs');
  const machine = options.machine;

  mkdirSync(tree, { recursive: true });

  if (machine === null) {
    writeFileSync(join(tree, 'README'), 'no agent here');
  } else {
    writeFileSync(join(tree, 'imp-agent'), buildMockELFHeader(machine, 4096));
  }

  await runChecked(
    ['mksquashfs', tree, drive, '-noappend', '-quiet', '-no-progress'],
    {},
    runCommand,
  );

  return drive;
}
