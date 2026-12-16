import { toSecretRef } from '../values';
import type { SecretRef } from '../values';
import { STALE_GENERATION } from './merge-grantable';

type Ref = Parameters<typeof toSecretRef>[0];

// Compares the secrets that the program lists with the ones in state, as sets of a name and the
// generation. A program that names a secret with no generation takes whatever generation state
// holds, except one that read marked stale.
export function isSameGrantable(old: readonly Ref[], next: readonly Ref[]): boolean {
  const oldRefs = old.map((ref) => toSecretRef(ref));
  const nextRefs = next.map((ref) => toSecretRef(ref));

  return (
    new Set(oldRefs.map((ref) => ref.name)).size ===
      new Set(nextRefs.map((ref) => ref.name)).size &&
    nextRefs.every((ref) => oldRefs.some((candidate) => isSameRef(candidate, ref)))
  );
}

function isSameRef(old: SecretRef, next: SecretRef): boolean {
  if (old.name !== next.name) {
    return false;
  }

  return next.generation === null
    ? old.generation !== STALE_GENERATION
    : next.generation === old.generation;
}
