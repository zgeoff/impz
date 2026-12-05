export interface BucketSpec {
  readonly size: number;
  readonly refillMs: number;
}

interface Bucket {
  readonly tokens: number;
  readonly at: number;
}

// keys must be few, such as leases, public imps or known clients: the map keeps
// a bucket for every key it has seen. The input is the key unless readKey names another.
export function createTokenBuckets<Input>(
  readSpec: (input: Input) => BucketSpec,
  now: () => number,
  readKey: (input: Input) => unknown = (input) => input,
): (input: Input) => boolean {
  const buckets = new Map<unknown, Bucket>();

  return (input) => {
    const at = now();
    const key = readKey(input);
    const spec = readSpec(input);
    const bucket = buckets.get(key) ?? { tokens: spec.size, at };
    const refilled = Math.min(spec.size, bucket.tokens + (at - bucket.at) / spec.refillMs);
    const isTaken = refilled >= 1;

    buckets.set(key, { tokens: isTaken ? refilled - 1 : refilled, at });

    return isTaken;
  };
}
