import { join } from 'node:path';
import { readClientVersion } from './read-client-version.ts';
import { verifyDigests } from './verify-digests.ts';

// Publishes the client package that this run's release-build job packed, when npm lacks its
// version, so a failed publish is retried by the next passed run. The tarball is the only thing
// that runs: --ignore-scripts keeps its lifecycle scripts off the runner that holds the token.
function main(): void {
  const directory = process.env['CLIENT_DIR'];

  if (directory === undefined || directory === '') {
    throw new Error('the step sets no CLIENT_DIR in its env');
  }

  const [name] = verifyDigests(directory, 'client.sha256');

  if (name === undefined) {
    throw new Error('client.sha256 lists no tarball');
  }

  const version = readClientVersion(name);
  const viewed = Bun.spawnSync(['npm', 'view', `@impz/client@${version}`, 'version']);

  if (viewed.stdout.toString().trim() === version) {
    console.log(`@impz/client@${version} is on npm already`);

    return;
  }

  // an absolute path, so npm does not read it as a GitHub user/repo
  const publish = Bun.spawnSync(
    [
      'npm',
      'publish',
      join(directory, name),
      '--ignore-scripts',
      '--provenance',
      '--access',
      'public',
      '--tag',
      'latest',
    ],
    { stdout: 'inherit', stderr: 'inherit' },
  );

  if (publish.exitCode !== 0) {
    process.exitCode = publish.exitCode;
  }
}

if (import.meta.main) {
  main();
}
