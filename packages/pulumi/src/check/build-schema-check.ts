import type * as z from 'zod';
import type { ResourceHandler } from '../types';
import { collectFailures, splitUnknown } from '../values';

// A check that holds the inputs to a Zod schema, and lets an unknown value through until the
// apply, when it is known.
export function buildSchemaCheck(schema: z.ZodType): ResourceHandler['check'] {
  return (_olds, news) => {
    const split = splitUnknown(news);
    const parsed = schema.safeParse(split.known);

    return {
      inputs: news,
      failures: parsed.success ? [] : collectFailures(parsed.error, split.unknownKeys),
    };
  };
}
