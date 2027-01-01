import * as z from 'zod';

export type Changed<T> = z.infer<ReturnType<typeof buildChangedSchema<z.ZodType<T>>>>;

// the answer of a call that stores work
export function buildChangedSchema<Result extends z.ZodType>(result: Result) {
  return z.object({
    // null when nothing was stored, because there was nothing left to do
    operationID: z.string().nullable(),

    // parked: the work waits for somebody, and `error` says for what
    state: z.enum(['running', 'parked', 'succeeded', 'failed', 'cancelled']),

    // null until the work has succeeded
    result: result.nullable(),

    // `code` is one of the API's error codes, and the message is the whole text to print
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
  });
}
