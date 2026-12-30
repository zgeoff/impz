import type { AnySchema } from '@orpc/contract';
import type * as z from 'zod';
import type { ProcedureRules } from './procedure-rules';

export interface PublicProcedure {
  readonly rules: ProcedureRules;
  readonly input: z.ZodType;
  readonly output: AnySchema | 'imp';
}

export interface PublicProcedures {
  readonly [name: string]: PublicProcedure | PublicProcedures;
}

export interface PublicError {
  readonly status: number;
  readonly message: string;
  readonly data?: z.ZodType;
  readonly tailor?: true;
}

export interface PublicPart {
  readonly flags?: Readonly<Record<string, string>>;
  readonly procedures?: PublicProcedures;
  readonly errors?: Readonly<Record<string, PublicError>>;
  readonly hookCodes?: { readonly start?: readonly string[]; readonly stop?: readonly string[] };
  readonly claimCodes?: readonly string[];
  readonly impFields?: Readonly<Record<string, z.ZodOptional | z.ZodExactOptional>>;
}
