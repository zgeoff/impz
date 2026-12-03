import { join } from 'node:path';
import { verifyDigests } from './verify-digests.ts';

// Attaches the CLI binaries that this run's release-build job stored to the release that the run
// tagged, after it checks each binary's SHA-256. --clobber replaces what a failed run left.
function main(): void {
  const tag = process.env['TAG'];
  const directory = process.env['CLI_DIR'];

  if (tag === undefined || tag === '' || directory === undefined || directory === '') {
    throw new Error('the step sets no TAG or CLI_DIR in its env');
  }

  const names = verifyDigests(directory, 'impz-cli.sha256');
  const files = names.map((name) => join(directory, name));

  const upload = Bun.spawnSync(['gh', 'release', 'upload', tag, ...files, '--clobber'], {
    stdout: 'inherit',
    stderr: 'inherit',
  });

  if (upload.exitCode !== 0) {
    process.exitCode = upload.exitCode;
  }
}

if (import.meta.main) {
  main();
}
