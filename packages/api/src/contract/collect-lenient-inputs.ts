import { ProcedureContract } from '@orpc/contract';
import * as z from 'zod';
import { collectLenientObjects } from './collect-lenient-objects';

export interface LenientInput {
  readonly procedure: string;
  readonly location: string;
}

// Lists each object in the input of a procedure of a contract that accepts a key it doesn't define,
// with the procedure's path and the object's location in its input.
export function collectLenientInputs(router: object, prefix = ''): LenientInput[] {
  return Object.entries(router).flatMap(([key, value]: [string, unknown]): LenientInput[] => {
    const procedure = `${prefix}${key}`;

    if (value instanceof ProcedureContract) {
      const inputs = (value['~orpc'].inputSchemas ?? []).filter(
        (input) => input instanceof z.ZodType,
      );

      return inputs.flatMap((input) =>
        collectLenientObjects(input).map((location) => ({ procedure, location })),
      );
    }

    return typeof value === 'object' && value !== null
      ? collectLenientInputs(value, `${procedure}.`)
      : [];
  });
}
