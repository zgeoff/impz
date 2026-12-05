import { $ } from 'bun';
import { getStepEnv } from '../lib/get-step-env.ts';

// Gives the image that this run pushed as sha-<commit> the release's version tag, by digest. A
// version tag that exists is left as it is, whatever it names: this run replaces nothing that a
// person or an earlier run published.
async function main(): Promise<void> {
  const image = getStepEnv(process.env, 'IMAGE');
  const digest = getStepEnv(process.env, 'DIGEST');
  const version = getStepEnv(process.env, 'VERSION');
  const ref = `${image}:${version}`;

  const inspected =
    await $`docker buildx imagetools inspect ${ref} --format ${'{{.Manifest.Digest}}'}`
      .nothrow()
      .quiet();

  if (inspected.exitCode === 0) {
    const held = inspected.stdout.toString().trim();

    const message =
      held === digest
        ? `${ref} names ${digest} already`
        : `${ref} names ${held}, not this run's ${digest}; it stays`;

    console.log(message);

    return;
  }

  // a 401, a 403 or a network error never reads as a missing tag
  if (!inspected.stderr.toString().includes(`${ref}: not found`)) {
    throw new Error(`cannot tell whether ${ref} exists:\n${inspected.stderr.toString()}`);
  }

  await $`docker buildx imagetools create --prefer-index=false --tag ${ref} ${`${image}@${digest}`}`;
}

if (import.meta.main) {
  await main();
}
