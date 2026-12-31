import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';
import { findBaseIndexProblem } from './find-base-index-problem.ts';
import { readJoinedTag } from './read-joined-tag.ts';
import type { ReadJoinedTagDeps } from './read-joined-tag.ts';

const digestPattern = /^sha256:[0-9a-f]{64}$/u;

const readDeps: ReadJoinedTagDeps = {
  inspect: async (taggedImage, args) => {
    const result = await $`docker buildx imagetools inspect ${taggedImage} ${args}`
      .nothrow()
      .quiet();

    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  },
  sleep: (delayMs) => Bun.sleep(delayMs),
  log: (line) => {
    console.log(line);
  },
};

// Joins the images that the runners checked into one index under the tag, by digest, after it has
// checked the index the registry would hold.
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

  const checked = { x86_64, arm64 };
  const sources = Object.values(checked).map((digest) => `${image}@${digest}`);

  const planned = await $`docker buildx imagetools create --dry-run --tag ${ref} ${sources}`.text();

  const plannedProblem = findBaseIndexProblem(planned, checked);

  if (plannedProblem !== null) {
    console.log(`::error::${ref} would not be the index of the checked images: ${plannedProblem}`);

    process.exitCode = 1;

    return;
  }

  await $`docker buildx imagetools create --tag ${ref} ${sources}`;

  const inspected = await readJoinedTag(readDeps, ref, ['--format', '{{.Manifest.Digest}}']);

  const digest = inspected.trim();

  if (!digestPattern.test(digest)) {
    console.log(`::error::the registry gave no valid digest for ${ref}: ${digest}`);

    process.exitCode = 1;

    return;
  }

  const raw = await readJoinedTag(readDeps, ref, ['--raw']);

  const problem = findBaseIndexProblem(raw, checked);

  if (problem !== null) {
    console.log(`::error::${ref} is not the index of the checked images: ${problem}`);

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
