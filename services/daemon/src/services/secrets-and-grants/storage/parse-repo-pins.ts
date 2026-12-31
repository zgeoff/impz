import * as z from 'zod';
import type { RepoPin } from '../../../platform/db/types';

const StoredPinsSchema = z.array(z.tuple([z.string(), z.number()]));

// The column holds name and ID pairs, not an object, so a repo named `__proto__` or `constructor`
// is data like any other.
export function parseRepoPins(json: string | null): RepoPin[] | null {
  return json === null
    ? null
    : StoredPinsSchema.parse(JSON.parse(json)).map(([name, id]) => ({ name, id }));
}
