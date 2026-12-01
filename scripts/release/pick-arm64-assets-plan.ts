export interface Arm64AssetsPlan {
  readonly isBuilt: boolean;
  readonly notice: string | null;
}

// A tree from before the arm64 guest has no arm64 guest to build, and a republish of its tag
// builds the assets it always had.
export function pickArm64AssetsPlan(hasArm64Guest: boolean): Arm64AssetsPlan {
  if (hasArm64Guest) {
    return { isBuilt: true, notice: null };
  }

  return {
    isBuilt: false,
    notice: 'this tree predates the arm64 guest, so the release has no arm64 assets',
  };
}
