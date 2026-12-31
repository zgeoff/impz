import { GrantFilterInputSchema } from '@impz/api';
import * as z from 'zod';

// A later impd may narrow a filter with a key this one doesn't know, and dropping that key would
// restore the grant wider. Such a filter reads as null, and the restore skips its grant. A grant
// with no filter is never in this list.
export const FilteredGrantSchema = z
  .object({
    secret: z.string(),
    filter: z.union([GrantFilterInputSchema, z.unknown().transform(() => null)]),
  })
  .readonly();
