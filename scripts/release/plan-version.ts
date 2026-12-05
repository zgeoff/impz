import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';

// The version of the commit under test, from its package.json. The release PR bumps it, so the
// run of the commit that the release tags builds images that report the release's version, and the
// image check holds the built image to it.
function main(): void {
  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const manifest: unknown = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8'));

  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string'
  ) {
    console.error('package.json holds no version');

    process.exitCode = 1;

    return;
  }

  appendFileSync(outputs, formatStepValues({ version: manifest.version }));
}

if (import.meta.main) {
  main();
}
