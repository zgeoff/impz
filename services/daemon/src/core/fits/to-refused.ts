import * as z from 'zod';
import { ImpdError } from '../../platform/errors/impd-error';
import { RefusalError } from '../errors/refusal-error';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

const JsonSchema = z.json();

// The refusal that an error with a code stands for. Throws any other error again.
export function toRefused(error: unknown): Refused {
  if (error instanceof RefusalError) {
    return error.refusal;
  }

  if (!(error instanceof ImpdError)) {
    throw error;
  }

  const text = JSON.stringify(error.data);

  return text === undefined
    ? buildRefused(String(error.code), error.message)
    : buildRefused(String(error.code), error.message, JsonSchema.parse(JSON.parse(text)));
}
