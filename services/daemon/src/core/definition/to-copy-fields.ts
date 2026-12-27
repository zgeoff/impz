import type { Definition } from '../write-imp/imp';

export function toCopyFields(definition: Definition) {
  const {
    imageName,
    imageDigest,
    cpuLimit,
    cpuWeight,
    isBackedUp,
    needsNewIdentity,
    needsDiskGrow,
    coldBoots,
    ...fields
  } = definition;

  return { ...fields, clonedDigest: imageDigest };
}
