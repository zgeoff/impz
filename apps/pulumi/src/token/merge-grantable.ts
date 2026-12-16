import type { SecretRef } from '../values';

// the generation that read puts on a name that impd lists as stale, which no real generation
// equals, so the next diff sends the program's list again
export const STALE_GENERATION = 'stale';

// The secrets of a token as read from impd, each with the generation that Pulumi's state holds
// for it, in the state's order. A name that state doesn't hold takes the secret's current
// generation, which is the one the token recorded unless the name is stale.
export function mergeGrantable(
  prior: readonly SecretRef[],
  names: readonly string[],
  staleNames: readonly string[],
  currentGenerations: ReadonlyMap<string, string>,
): SecretRef[] {
  const kept = prior.filter((ref) => names.includes(ref.name));
  const added = names.filter((name) => !prior.some((ref) => ref.name === name));

  return [
    ...kept,
    ...added.map((name) => ({ name, generation: currentGenerations.get(name) ?? null })),
  ].map((ref) =>
    staleNames.includes(ref.name) ? { name: ref.name, generation: STALE_GENERATION } : ref,
  );
}
