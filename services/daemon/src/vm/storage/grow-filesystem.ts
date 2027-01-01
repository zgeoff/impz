import { runChecked } from '@impz/shared/commands/run-checked';
import type { CommandRunner } from '../../platform/process/command-runner';
import { resizeFilesystem } from './wait-for-disk-writer';

export async function growFilesystem(disk: string, run: CommandRunner): Promise<boolean> {
  const header = await runChecked(['dumpe2fs', '-h', disk], {}, run);

  const state = /^Filesystem state:[ \t]*(?<state>[^\r\n]+)$/mu
    .exec(header)
    ?.groups?.['state']?.trim();

  const features = /^Filesystem features:[ \t]*(?<features>[^\r\n]+)$/mu
    .exec(header)
    ?.groups?.['features']?.trim();

  if (
    state !== 'clean' ||
    features === undefined ||
    !/^[\w-]+(?:[ \t]+[\w-]+)*$/u.test(features) ||
    features.includes('needs_recovery')
  ) {
    return false;
  }

  await resizeFilesystem(disk, run);

  return true;
}
