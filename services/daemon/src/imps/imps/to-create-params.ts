import { toExactOptional } from '@zgeoff/std';
import { CreateParamsSchema } from './create-operation';
import type { CreateParams } from './create-operation';

// a create's input as its operation keeps it, with no field that the caller left out
export function toCreateParams(input: Readonly<Record<string, unknown>>): CreateParams {
  return CreateParamsSchema.parse(toExactOptional(input));
}
