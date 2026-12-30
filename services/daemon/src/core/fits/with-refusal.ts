import { toSettledResult } from '@zgeoff/std';
import * as z from 'zod';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

const JsonSchema = z.json();

// Runs a rule that throws what it refuses, and answers with the refusal. Any other failure throws.
export async function withRefusal<T>(
  work: () => Promise<T>,
  showError: (error: unknown) => unknown = (error) => error,
): Promise<T | Refused> {
  const settled = await toSettledResult(work());

  if (settled.status === 'fulfilled') {
    return settled.value;
  }

  const error = showError(settled.reason);

  if (!(error instanceof ImpdError)) {
    throw error;
  }

  const text = JSON.stringify(error.data);

  return text === undefined
    ? buildRefused(String(error.code), error.message)
    : buildRefused(String(error.code), error.message, JsonSchema.parse(JSON.parse(text)));
}
