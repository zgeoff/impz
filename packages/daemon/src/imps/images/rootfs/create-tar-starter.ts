import type { SpawnTar, TarProcess } from './types';

// LC_ALL=C keeps tar's listing and warnings in English, the form their parsers read.
export function createTarStarter(spawn: SpawnTar): (argv: readonly string[]) => TarProcess {
  return (argv) =>
    spawn([...argv], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, LC_ALL: 'C' },
    });
}
