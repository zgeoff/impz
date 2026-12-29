import * as z from 'zod';

const StoredKeySchema = z
  .tuple([z.string(), z.string(), z.string()])
  .transform((parts) => parts[2]);

// the retry key as its caller sent it, from the form that also names the caller
export function parseRetryKey(stored: string): string {
  return StoredKeySchema.parse(JSON.parse(stored));
}
