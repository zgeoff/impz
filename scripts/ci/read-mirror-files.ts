import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';

interface MirroredImageFile {
  readonly path: string;
  readonly text: string;
}

// The files whose images the CI jobs that boot VMs, build the host image or run the headscale lane
// pull, as pathspecs for git.
const mirrorFilePatterns = [
  'host/Dockerfile',
  'images/base/Dockerfile',
  'packages/daemon/e2e/fixtures/*Dockerfile*',
  'packages/e2e-harness/src/e2e-images.ts',
  'scripts/dev/headscale-images.ts',
  'scripts/ci/set-up-runner.ts',
  '.github/actions/e2e-build/action.yml',
  '.github/workflows/main.yml',
];

// Reads each tracked file of those patterns under the root.
export async function readMirrorFiles(root: string): Promise<MirroredImageFile[]> {
  const listed = await $`git ls-files -- ${mirrorFilePatterns}`.cwd(root).text();

  return listed
    .split('\n')
    .filter((path) => path !== '')
    .map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }));
}
