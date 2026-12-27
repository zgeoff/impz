import type * as z from 'zod';
import type { ProcedureRules } from './procedure-rules';

export function procedure<const Rules extends ProcedureRules>(rules: Rules) {
  return {
    input<Input extends z.ZodType>(input: Input) {
      return {
        output<Output extends z.ZodType | 'imp'>(output: Output) {
          return { rules, input, output } as const;
        },
      };
    },
  };
}
