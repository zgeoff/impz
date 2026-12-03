import { appendFileSync } from 'node:fs';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';
import { pickArm64AssetsPlan } from './pick-arm64-assets-plan.ts';
import { probeArm64Tree } from './probe-arm64-tree.ts';

// Decides, before any build, whether the checked-out tree builds arm64 assets.
function main(): void {
  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const plan = pickArm64AssetsPlan(probeArm64Tree(tree));

  if (plan.notice !== null) {
    console.log(`::notice::${plan.notice}`);
  }

  appendFileSync(outputs, formatStepValues({ build: String(plan.isBuilt) }));
}

if (import.meta.main) {
  main();
}
