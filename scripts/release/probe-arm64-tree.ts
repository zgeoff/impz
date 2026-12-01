import { existsSync } from 'node:fs';
import { join } from 'node:path';

// A tree from before the arm64 guest has no arm64 kernel config, and a republish of its tag
// releases what it always did: x86_64 assets and one x86_64 base image.
export function probeArm64Tree(tree: string): boolean {
  return existsSync(join(tree, 'kernel', 'config-base-arm64'));
}
