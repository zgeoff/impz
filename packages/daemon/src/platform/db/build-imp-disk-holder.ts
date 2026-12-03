// The hold of an imp whose disk was cloned from an artifact, apart from the `imp:<id>` hold that an
// imp has on its own checkpoints. The artifact stays while the disk needs it.
export function buildImpDiskHolder(impId: string): `imp:${string}` {
  return `imp:${impId}:disk`;
}
