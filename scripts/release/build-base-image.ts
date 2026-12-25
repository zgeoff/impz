import { join } from 'node:path';
import { $ } from 'bun';
import { getStepEnv } from '../lib/get-step-env.ts';
import { parseGuestArch } from './parse-guest-arch.ts';
import type { GuestArch } from './types.ts';

const RETRY_RATE_LIMITED = join(import.meta.dir, '../ci/retry-rate-limited.sh');
const PLATFORMS: Record<GuestArch, string> = { x86_64: 'linux/amd64', arm64: 'linux/arm64' };

// The one argument is the GuestArch, x86_64 when it is left out. Loads into the runner's docker, so the image checked is the image pushed. The revision is the
// commit checked out, which is the commit the run tested.
async function main(arch: GuestArch): Promise<void> {
  const baseImage = getStepEnv(process.env, 'BASE_IMAGE');
  const pushTag = getStepEnv(process.env, 'PUSH_TAG');
  const version = getStepEnv(process.env, 'VERSION');
  const source = getStepEnv(process.env, 'SOURCE');
  const tree = getStepEnv(process.env, 'GITHUB_WORKSPACE');

  const head = await $`git -C ${tree} rev-parse HEAD`.text();

  const labels = [
    `org.opencontainers.image.source=${source}`,
    `org.opencontainers.image.revision=${head.trim()}`,
    `org.opencontainers.image.version=${version}`,
    'org.opencontainers.image.description=imp base image: Ubuntu 26.04 with the Docker engine',
  ].flatMap((label) => ['--label', label]);

  await $`${RETRY_RATE_LIMITED} docker buildx build images/base --platform ${PLATFORMS[arch]} --load --tag ${`${baseImage}:${pushTag}`} ${labels}`.cwd(
    tree,
  );
}

if (import.meta.main) {
  await main(parseGuestArch(process.argv[2]));
}
