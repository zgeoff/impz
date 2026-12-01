import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';
import { findTreeScript } from './find-tree-script.ts';
import { pickArm64AssetsPlan } from './pick-arm64-assets-plan.ts';

// Decides, before any build, whether the checked-out tree builds arm64 assets.
function main(): void {
  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const script = findTreeScript('build-arm64-assets.sh', (path) => existsSync(join(tree, path)));
  const plan = pickArm64AssetsPlan(script !== null);

  if (plan.notice !== null) {
    console.log(`::notice::${plan.notice}`);
  }

  appendFileSync(outputs, formatStepValues({ build: String(plan.isBuilt) }));
}

if (import.meta.main) {
  main();
}
