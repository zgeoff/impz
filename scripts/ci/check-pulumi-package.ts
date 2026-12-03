import { join } from 'node:path';
import { $ } from 'bun';

// Packs @impz/pulumi and checks the tarball in one step, so a failed pack stops the step with its
// own error and never hands the check an empty path.
export async function checkPulumiPackage(releaseScripts: string): Promise<void> {
  const packed = await $`${join(releaseScripts, 'pack-pulumi.sh')}`.text();

  const tarball = packed.trim();

  if (tarball === '') {
    throw new Error('pack-pulumi.sh printed no tarball path');
  }

  await $`${join(releaseScripts, 'check-pulumi-package.sh')} ${tarball}`;
}

if (import.meta.main) {
  await checkPulumiPackage(join(import.meta.dir, '..', 'release'));
}
