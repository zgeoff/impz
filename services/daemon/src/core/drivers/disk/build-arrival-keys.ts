const PRIVATE_KEY = /^saved-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;

export function buildArrivalKeys(nonce: string): {
  readonly stage: string;
  readonly final: string;
} {
  return { stage: `new-${nonce}`, final: `saved-${nonce}` };
}

export function isArrivalFinalKey(key: string): boolean {
  return PRIVATE_KEY.test(key);
}

export function isArrivalKeyPair(stage: string, final: string): boolean {
  return isArrivalFinalKey(final) && stage === `new-${final.slice('saved-'.length)}`;
}

export function requireArtifactPublication(stage: string | null, key: string): void {
  if (isArrivalFinalKey(key) && (stage === null || !isArrivalKeyPair(stage, key))) {
    throw new Error(`${key} is reserved for its saved-file arrival.`);
  }
}
