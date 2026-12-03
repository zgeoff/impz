import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getStepEnv } from '../lib/get-step-env.ts';
import { collectChangedCLIDigests } from './collect-changed-cli-digests.ts';
import { isCLIBinaryName } from './is-cli-binary-name.ts';

// Fails when the release already holds CLI binaries, attached by the main run that tested them,
// and this workflow's rebuild of the tag made different bytes, so the release workflow never
// replaces a tested and attested binary with an untested one.
function main(): void {
  const tag = getStepEnv(process.env, 'TAG');
  const dist = join(getStepEnv(process.env, 'GITHUB_WORKSPACE'), 'dist');

  const assets = Bun.spawnSync([
    'gh',
    'release',
    'view',
    tag,
    '--json',
    'assets',
    '--jq',
    '.assets[].name',
  ]);

  if (assets.exitCode !== 0) {
    throw new Error(`cannot read the assets of ${tag}: ${assets.stderr.toString()}`);
  }

  const names = assets.stdout.toString().split('\n');

  if (!names.includes('SHA256SUMS')) {
    if (names.some((name) => isCLIBinaryName(name))) {
      throw new Error(
        `${tag} holds CLI binaries but no SHA256SUMS; rerun the publish job of its commit's main run to finish the upload before this workflow replaces them`,
      );
    }

    console.log(`${tag} holds no SHA256SUMS yet; nothing to compare`);

    return;
  }

  const attached = Bun.spawnSync([
    'gh',
    'release',
    'download',
    tag,
    '--pattern',
    'SHA256SUMS',
    '--output',
    '-',
  ]);

  if (attached.exitCode !== 0) {
    throw new Error(`cannot download SHA256SUMS of ${tag}: ${attached.stderr.toString()}`);
  }

  const changed = collectChangedCLIDigests(
    attached.stdout.toString(),
    readFileSync(join(dist, 'SHA256SUMS'), 'utf8'),
  );

  if (changed.length > 0) {
    console.error(`this build of ${tag} differs from the release's attached ${changed.join(', ')}`);

    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main();
}
