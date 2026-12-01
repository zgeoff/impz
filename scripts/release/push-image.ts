import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { $ } from 'bun';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';
import { parsePushedDigest } from './parse-pushed-digest.ts';

// The digest comes from the push itself, so the attestation names exactly what this runner pushed. A step that sets DIGEST_FILE also gets the digest in that file, for a later job.
async function main(): Promise<void> {
  const image = getStepEnv(process.env, 'IMAGE');
  const builtTag = getStepEnv(process.env, 'BUILT_TAG');
  const pushTag = getStepEnv(process.env, 'PUSH_TAG');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const ref = `${image}:${pushTag}`;

  if (builtTag !== pushTag) {
    await $`docker tag ${`${image}:${builtTag}`} ${ref}`;
  }

  const pushed = await $`docker push ${ref}`.text();

  process.stdout.write(pushed);

  const digest = parsePushedDigest(pushed);

  if (digest === null) {
    console.log(`::error::the push of ${ref} printed no digest`);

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
