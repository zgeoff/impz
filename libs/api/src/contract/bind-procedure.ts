import { oc } from '@orpc/contract';
import type { ErrorMap } from '@orpc/contract';
import type * as z from 'zod';
import type { ProcedureRules } from '../public/procedure-rules';

interface Declaration<Input> {
  readonly input: Input;
  readonly rules: ProcedureRules;
}

export function bindProcedure<
  Input extends z.ZodType,
  Output extends z.ZodType,
  Errors extends ErrorMap,
>(declaration: Declaration<Input>, output: Output, errors: Errors) {
  return oc
    .errors(errors)
    .meta({
      name: 'impz/rules',
      init: (meta) => ({ ...meta, ...declaration.rules }),
    })
    .input(declaration.input)
    .output(output);
}
