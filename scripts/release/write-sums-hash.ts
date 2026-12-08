import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';

// Outputs the SHA-256 of SHA256SUMS, which the shared release-assets workflow checks the
// downloaded list against before it trusts any file the list names.
function main(): void {
  const sumsPath = getStepEnv(process.env, 'SUMS_PATH');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const digest = createHash('sha256').update(readFileSync(sumsPath)).digest('hex');

  appendFileSync(outputs, formatStepValues({ 'sums-sha256': digest }));
}

if (import.meta.main) {
  main();
}
