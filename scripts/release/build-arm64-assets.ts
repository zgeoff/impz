import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { getStepEnv } from '../lib/get-step-env.ts';

const ASSETS = ['Image-arm64', 'imp-system-arm64.squashfs'];

// Builds the arm64 kernel and system drive of the checked-out tree natively, into the folder named
// by the first argument. Any more arguments go to the `docker buildx build`, such as the
// --cache-from that a runner needs to keep the kernel layer.
async function main(): Promise<void> {
  const [outDir, ...buildxArgs] = process.argv.slice(2);

  if (outDir === undefined) {
    console.error('usage: build-arm64-assets.ts <output folder> [buildx args...]');

    process.exitCode = 2;

    return;
  }

  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const out = join(tree, outDir);

  mkdirSync(out, { recursive: true });

  await $`docker buildx build -f host/Dockerfile --target system-files --platform linux/arm64 --output ${`type=local,dest=${out}`} ${buildxArgs} ${tree}`.cwd(
    tree,
  );

  const missing = ASSETS.filter((asset) => !existsSync(join(out, asset)));

  if (missing.length > 0) {
    console.log(`::error::the build left no ${missing.join(' or ')} in ${out}`);

    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
