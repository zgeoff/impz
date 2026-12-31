import * as z from 'zod';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

const JsonSchema = z.json();

// Older parts throw a refusal. Gives it as a value, and throws any other error again.
export function toRefused(error: unknown): Refused {
  if (!(error instanceof ImpdError)) {
    throw error;
  }

  const text = JSON.stringify(error.data);

  return text === undefined
    ? buildRefused(String(error.code), error.message)
    : buildRefused(String(error.code), error.message, JsonSchema.parse(JSON.parse(text)));
}
