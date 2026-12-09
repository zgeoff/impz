import { ProcedureContract } from '@orpc/contract';
import * as z from 'zod';
import { collectLenientObjects } from './collect-lenient-objects';

export const NO_INPUT_LOCATION = 'no input schema';

export interface LenientInput {
  readonly procedure: string;
  readonly location: string;
}

// Lists each object in the input of a procedure of a contract that accepts a key it doesn't define,
// with the procedure's path and the object's location in its input. A procedure with no input
// schema passes any input on to its handler, so it is listed with the location NO_INPUT_LOCATION.
export function collectLenientInputs(router: object, prefix = ''): LenientInput[] {
  return Object.entries(router).flatMap(([key, value]: [string, unknown]): LenientInput[] => {
    const procedure = `${prefix}${key}`;

    if (value instanceof ProcedureContract) {
      const inputs = (value['~orpc'].inputSchemas ?? []).filter(
        (input) => input instanceof z.ZodType,
      );

      if (inputs.length === 0) {
        return [{ procedure, location: NO_INPUT_LOCATION }];
      }

      return inputs.flatMap((input) =>
        collectLenientObjects(input).map((location) => ({ procedure, location })),
      );
    }

    return typeof value === 'object' && value !== null
      ? collectLenientInputs(value, `${procedure}.`)
      : [];
  });
}
