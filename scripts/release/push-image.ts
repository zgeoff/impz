import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { $ } from 'bun';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';

const digestPattern = /^sha256:[0-9a-f]{64}$/u;

// The digest comes from the registry, after the push, so the attestation names exactly what was
// pushed. A step that sets DIGEST_FILE also gets the digest in that file, for a later job.
async function main(): Promise<void> {
  const image = getStepEnv(process.env, 'IMAGE');
  const builtTag = getStepEnv(process.env, 'BUILT_TAG');
  const pushTag = getStepEnv(process.env, 'PUSH_TAG');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const ref = `${image}:${pushTag}`;

  if (builtTag !== pushTag) {
    await $`docker tag ${`${image}:${builtTag}`} ${ref}`;
  }

  await $`docker push ${ref}`;

  const inspected =
    await $`docker buildx imagetools inspect ${ref} --format ${'{{.Manifest.Digest}}'}`.text();

  const digest = inspected.trim();

  if (!digestPattern.test(digest)) {
    console.log(`::error::the registry gave no valid digest for ${ref}: ${digest}`);

    process.exitCode = 1;

    return;
  }

  appendFileSync(outputs, formatStepValues({ digest }));

  const digestFile = process.env['DIGEST_FILE'];

  if (digestFile !== undefined && digestFile !== '') {
    mkdirSync(dirname(digestFile), { recursive: true });
    writeFileSync(digestFile, `${digest}\n`);
  }
}

if (import.meta.main) {
  await main();
}
