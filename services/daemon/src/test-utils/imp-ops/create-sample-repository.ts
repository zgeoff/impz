import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import invariant from 'tiny-invariant';

interface SampleRepositoryOptions {
  // the release whose own code wrote the backup, such as v9.0.0-rc.3
  readonly release: string;
  readonly repoDir: string;
}

// Fills the folder of a stub restic with one stored backup, whose ID is the release. Each sample is
// the tree that the release's own code handed to restic, made once in a checkout of its tag. Never
// write one again with newer code.
export async function createSampleRepository(options: SampleRepositoryOptions): Promise<void> {
  const release = options.release;
  const directory = join(options.repoDir, release);

  mkdirSync(directory);

  const sample = join(import.meta.dir, 'backup-samples', `${release}.tar.gz`);

  const unpacked = await runCommand(['tar', '-xzf', sample, '-C', directory]);

  invariant(unpacked.exitCode === 0, `cannot unpack ${sample}: ${unpacked.stderr}`);

  writeFileSync(
    join(options.repoDir, 'snapshots.json'),
    JSON.stringify([
      {
        id: release,
        time: '2026-10-02T00:00:00.000Z',
        paths: ['/srv/impd/backup/tree'],
        tags: ['imp-backup', 'imp=hazel', 'imp=maple', 'imp=rowan'],
      },
    ]),
  );
}
