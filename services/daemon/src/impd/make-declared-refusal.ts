import * as z from 'zod';
import { RefusalError } from '../core/errors/refusal-error';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { ImpdError } from '../platform/errors/impd-error';

type ErrorMap = Readonly<Record<string, object | undefined>>;

const DataSchema = z.json().optional();

// Gives the function that turns a thrown error into the refusal that a procedure declares, and
// throws any other error again.
export function makeDeclaredRefusal(errorMap: ErrorMap): (error: unknown) => Refused {
  const schemas = new Map<string, z.ZodType | null>(
    Object.entries(errorMap).map(([code, declared]) => [
      code,
      declared !== undefined && 'data' in declared && declared.data instanceof z.ZodType
        ? declared.data
        : null,
    ]),
  );

  return (error) => {
    if (!(error instanceof ImpdError)) {
      throw error;
    }

    const code = String(error.code);
    const schema = schemas.get(code);
    const data = DataSchema.safeParse(error.data);

    if (schema === undefined || !data.success || !hasDeclaredData(schema, data.data)) {
      throw error;
    }

    return error instanceof RefusalError
      ? error.refusal
      : buildRefused(code, error.message, data.data);
  };
}

function hasDeclaredData(schema: z.ZodType | null, data: unknown): boolean {
  return schema === null ? data === undefined : schema.safeParse(data).success;
}
