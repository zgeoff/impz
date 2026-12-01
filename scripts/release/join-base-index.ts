import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';
import { findBaseIndexProblem } from './find-base-index-problem.ts';
import { probeArm64Tree } from './probe-arm64-tree.ts';

const digestPattern = /^sha256:[0-9a-f]{64}$/u;

// Joins the images that the runners checked into one index under the tag, by digest, after it has
// checked the index the registry would hold. A tree from before the arm64 guest has one x86_64
// image, which takes the tag as it is, with no index around it, so the digest stays the checked one.
async function main(): Promise<void> {
  const image = getStepEnv(process.env, 'IMAGE');
  const pushTag = getStepEnv(process.env, 'PUSH_TAG');
  const digestsDir = getStepEnv(process.env, 'DIGESTS_DIR');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const ref = `${image}:${pushTag}`;
  const hasArm64Tree = probeArm64Tree(tree);
  const x86_64 = readDigest(join(digestsDir, 'x86_64'));
  const arm64 = hasArm64Tree ? readDigest(join(digestsDir, 'arm64')) : null;

  if (x86_64 === null || (hasArm64Tree && arm64 === null)) {
    console.log(`::error::a base image digest in ${digestsDir} is missing or not a sha256 digest`);

    process.exitCode = 1;

    return;
  }

  const checked = arm64 === null ? { x86_64 } : { x86_64, arm64 };
  const sources = Object.values(checked).map((digest) => `${image}@${digest}`);

  if (arm64 !== null) {
    const planned =
      await $`docker buildx imagetools create --dry-run --tag ${ref} ${sources}`.text();

    const problem = findBaseIndexProblem(planned, checked);

    if (problem !== null) {
      console.log(`::error::${ref} would not be the index of the checked images: ${problem}`);

      process.exitCode = 1;

      return;
    }
  }

  const copyFlags = arm64 === null ? ['--prefer-index=false'] : [];

  await $`docker buildx imagetools create ${copyFlags} --tag ${ref} ${sources}`;

  const inspected =
    await $`docker buildx imagetools inspect ${ref} --format ${'{{.Manifest.Digest}}'}`.text();

  const digest = inspected.trim();

  if (!digestPattern.test(digest)) {
    console.log(`::error::the registry gave no valid digest for ${ref}: ${digest}`);

    process.exitCode = 1;

    return;
  }

  if (arm64 === null && digest !== x86_64) {
    console.log(`::error::${ref} is ${digest}, not the checked image ${x86_64}`);

    process.exitCode = 1;

    return;
  }

  if (arm64 !== null) {
    const raw = await $`docker buildx imagetools inspect ${ref} --raw`.text();

    const problem = findBaseIndexProblem(raw, checked);

    if (problem !== null) {
      console.log(`::error::${ref} is not the index of the checked images: ${problem}`);

      process.exitCode = 1;

      return;
    }
  }

  appendFileSync(outputs, formatStepValues({ digest }));
}

function readDigest(path: string): string | null {
  try {
    const digest = readFileSync(path, 'utf8').trim();

    return digestPattern.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

if (import.meta.main) {
  await main();
}
