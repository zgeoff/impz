import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { getStepEnv } from '../lib/get-step-env.ts';
import { findTreeScript } from './find-tree-script.ts';
import { parseGuestArch } from './parse-guest-arch.ts';
import { pickBaseCheckArgs } from './pick-base-check-args.ts';
import { probeArm64Tree } from './probe-arm64-tree.ts';

// Runs the check-base-image.sh of the checked-out tree, with the arguments that tree's script takes.
async function main(): Promise<void> {
  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const imageRef = getStepEnv(process.env, 'IMAGE_REF');
  const arch = parseGuestArch(getStepEnv(process.env, 'ARCH'));
  const script = findTreeScript('check-base-image.sh', (path) => existsSync(join(tree, path)));

  if (script === null) {
    console.error(
      'the checked-out tree has no check-base-image.sh in scripts/release, scripts or host',
    );

    process.exitCode = 1;

    return;
  }

  const args = pickBaseCheckArgs(imageRef, arch, probeArm64Tree(tree));

  const result = await $`${join(tree, script)} ${args}`.cwd(tree).nothrow();

  process.exitCode = result.exitCode;
}

if (import.meta.main) {
  await main();
}
