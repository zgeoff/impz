import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';

// A version already on npm is skipped, so a republish is safe. npm's `latest` moves only to the
// newest release, as the image's does, and a republish of an older one goes out under `previous`.
async function main(): Promise<void> {
  const version = getStepEnv(process.env, 'VERSION');
  const isNewest = getStepEnv(process.env, 'IS_NEWEST') === 'true';
  const isTestingEnabled = getStepEnv(process.env, 'TESTING_ENABLED') === 'true';
  const isPulumiEnabled = getStepEnv(process.env, 'PULUMI_ENABLED') === 'true';
  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const client = !(await probePublished('@impz/client', version));

  // an older tag has no packages/testing, so it plans the client alone
  const testing =
    isTestingEnabled &&
    existsSync(join(tree, 'packages', 'testing', 'package.json')) &&
    !(await probePublished('@impz/testing', version));

  // an older tag has no packages/pulumi either
  const pulumi =
    isPulumiEnabled &&
    existsSync(join(tree, 'packages', 'pulumi', 'package.json')) &&
    !(await probePublished('@impz/pulumi', version));

  appendFileSync(
    outputs,
    formatStepValues({ client: String(client), testing: String(testing), pulumi: String(pulumi) }),
  );

  if (!client && !testing && !pulumi) {
    appendFileSync(outputs, formatStepValues({ publish: 'false' }));

    return;
  }

  appendFileSync(
    outputs,
    formatStepValues({ dist_tag: isNewest ? 'latest' : 'previous', publish: 'true' }),
  );
}

async function probePublished(name: string, version: string): Promise<boolean> {
  const viewed = await $`npm view ${`${name}@${version}`} version`.nothrow().quiet();

  if (viewed.stdout.toString().trim() !== version) {
    return false;
  }

  console.error(`${name}@${version} is on npm already`);

  return true;
}

if (import.meta.main) {
  await main();
}
