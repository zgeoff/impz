import type { JsonValue } from '@impz/durable';
import * as z from 'zod';

// A step's result, which keeps what the earlier steps learned and leaves out what none has yet
export function toResult(progress: Readonly<object>): { readonly result: JsonValue } {
  // a round trip through JSON drops the fields that are undefined, which structuredClone keeps
  // oxlint-disable-next-line unicorn/prefer-structured-clone
  return { result: z.json().parse(JSON.parse(JSON.stringify(progress))) };
}
