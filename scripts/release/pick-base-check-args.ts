import type { GuestArch } from './types.ts';

// check-base-image.sh of a tree from before the arm64 guest takes the image alone, and checks it
// as linux/amd64.
export function pickBaseCheckArgs(
  imageRef: string,
  arch: GuestArch,
  hasArm64Tree: boolean,
): string[] {
  return hasArm64Tree ? [imageRef, arch] : [imageRef];
}
