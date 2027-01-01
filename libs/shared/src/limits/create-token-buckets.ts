export interface BucketSpec {
  readonly size: number;
  readonly refillMs: number;
}

interface Bucket {
  readonly tokens: number;
  readonly at: number;
}

export interface TokenBuckets<Input> {
  // takes a token from the input's bucket, and returns whether one was there
  (input: Input): boolean;

  // drops the bucket of the key, so the key's next input starts with a full one
  readonly forget: (key: unknown) => void;
}

// The map keeps a bucket for every key it has seen, so the owner of a key that goes away, such as
// a lease, forgets it. The input is the key unless readKey names another.
export function createTokenBuckets<Input>(
  readSpec: (input: Input) => BucketSpec,
  now: () => number,
  readKey: (input: Input) => unknown = (input) => input,
): TokenBuckets<Input> {
  const buckets = new Map<unknown, Bucket>();

  const tryTake = (input: Input): boolean => {
    const at = now();
    const key = readKey(input);
    const spec = readSpec(input);
    const bucket = buckets.get(key) ?? { tokens: spec.size, at };
    const refilled = Math.min(spec.size, bucket.tokens + (at - bucket.at) / spec.refillMs);
    const isTaken = refilled >= 1;

    buckets.set(key, { tokens: isTaken ? refilled - 1 : refilled, at });

    return isTaken;
  };

  return Object.assign(tryTake, {
    forget: (key: unknown): void => {
      buckets.delete(key);
    },
  });
}
