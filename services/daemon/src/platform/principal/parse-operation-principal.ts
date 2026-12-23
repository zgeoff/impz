import { PrincipalIdSchema } from '@impz/api';
import type { PrincipalId } from '@impz/api';
import * as z from 'zod';

const StoredPrincipalSchema = z
  .preprocess(parseJson, z.tuple([z.string(), z.string()]))
  .transform(([iss, sub]) => ({ iss, sub }))
  .pipe(PrincipalIdSchema);

// Who started an operation, null for the work that impd starts itself
export function parseOperationPrincipal(stored: string): PrincipalId | null {
  return StoredPrincipalSchema.safeParse(stored).data ?? null;
}

function parseJson(text: unknown): unknown {
  try {
    const value: unknown = JSON.parse(String(text));

    return value;
  } catch {
    return null;
  }
}
