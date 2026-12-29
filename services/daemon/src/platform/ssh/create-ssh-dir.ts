import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function createSshDir(dataDir: string): string {
  const directory = join(dataDir, 'ssh');

  mkdirSync(directory, { recursive: true, mode: 0o700 });

  return directory;
}
