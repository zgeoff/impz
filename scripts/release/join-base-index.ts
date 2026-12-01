import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';
import { findBaseIndexProblem } from './find-base-index-problem.ts';

const digestPattern = /^sha256:[0-9a-f]{64}$/u;

// Joins the two images that the runners of each architecture checked and pushed into one index under
// the tag, by digest. The registry's own index is read back and compared with the checked digests,
// so the image in the index is the image that passed its check.
async function main(): Promise<void> {
  const image = getStepEnv(process.env, 'IMAGE');
  const pushTag = getStepEnv(process.env, 'PUSH_TAG');
  const digestsDir = getStepEnv(process.env, 'DIGESTS_DIR');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const ref = `${image}:${pushTag}`;
  const x86_64 = readDigest(join(digestsDir, 'x86_64'));
  const arm64 = readDigest(join(digestsDir, 'arm64'));

  if (x86_64 === null || arm64 === null) {
    console.log(`::error::a base image digest in ${digestsDir} is missing or not a sha256 digest`);

    process.exitCode = 1;

    return;
  }

  await $`docker buildx imagetools create --tag ${ref} ${`${image}@${x86_64}`} ${`${image}@${arm64}`}`;

  const raw = await $`docker buildx imagetools inspect ${ref} --raw`.text();

  const problem = findBaseIndexProblem(raw, { x86_64, arm64 });

  if (problem !== null) {
    console.log(`::error::${ref} is not the index of the checked images: ${problem}`);

    process.exitCode = 1;

    return;
  }

  const inspected =
    await $`docker buildx imagetools inspect ${ref} --format ${'{{.Manifest.Digest}}'}`.text();

  const digest = inspected.trim();

  if (!digestPattern.test(digest)) {
    console.log(`::error::the registry gave no valid digest for ${ref}: ${digest}`);

    process.exitCode = 1;

    return;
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
