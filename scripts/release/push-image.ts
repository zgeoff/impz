import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { $ } from 'bun';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';
import { isPushRefused } from './is-push-refused.ts';
import { parsePushedDigest } from './parse-pushed-digest.ts';

// The digest comes from the push itself, so the attestation names exactly what this runner pushed. A step that sets DIGEST_FILE also gets the digest in that file, for a later job.
async function main(): Promise<void> {
  const image = getStepEnv(process.env, 'IMAGE');
  const builtTag = getStepEnv(process.env, 'BUILT_TAG');
  const pushTag = getStepEnv(process.env, 'PUSH_TAG');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const ref = `${image}:${pushTag}`;
  const retrySeconds = Number(process.env['PUSH_RETRY_SECONDS'] ?? '15');

  if (builtTag !== pushTag) {
    await $`docker tag ${`${image}:${builtTag}`} ${ref}`;
  }

  const pushed = await runPush(ref, retrySeconds * 1000);

  if (pushed === null) {
    process.exitCode = 1;

    return;
  }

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

const PUSH_TRIES = 3;

// docker push gives up on passing registry errors, such as GHCR's "unknown blob" on one layer of
// each push. A try that pushed a layer no earlier try pushed spends none of the tries, and an
// image's layers are finite, so the tries still end.
async function runPush(ref: string, retryDelayMs: number): Promise<string | null> {
  const failures = { withoutProgress: 0 };

  const pushedLayers = new Set<string>();

  for (let attempt = 1; ; attempt += 1) {
    const result = await $`docker push ${ref}`.nothrow().quiet();

    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();

    process.stdout.write(stdout);
    process.stderr.write(stderr);

    if (result.exitCode === 0) {
      return stdout;
    }

    // a workflow command ends at its first newline or carriage return
    const error = stderr.trim().replaceAll(/[\r\n]+/gu, ' ') || `exit ${result.exitCode}`;
    const layerCount = pushedLayers.size;

    for (const match of stdout.matchAll(/^(?<layer>[0-9a-f]+): Pushed$/gmu)) {
      pushedLayers.add(match.groups?.['layer'] ?? '');
    }

    if (pushedLayers.size === layerCount) {
      failures.withoutProgress += 1;
    }

    console.log(
      `::warning::try ${attempt} to push ${ref} failed, ${failures.withoutProgress} of ${PUSH_TRIES} with no new layer pushed: ${error}`,
    );

    if (isPushRefused(stderr) || failures.withoutProgress === PUSH_TRIES) {
      console.log(`::error::the push of ${ref} failed: ${error}`);

      return null;
    }

    await Bun.sleep(retryDelayMs);
  }
}

if (import.meta.main) {
  await main();
}
