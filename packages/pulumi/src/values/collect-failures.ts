import type * as z from 'zod';

export interface CheckFailure {
  readonly property: string;
  readonly reason: string;
}

// Turns the issues of a failed parse into check failures. An issue on a property whose value is
// unknown in a preview is not a failure yet. Zod's messages never hold the input.
export function collectFailures(
  error: z.ZodError,
  unknownKeys: ReadonlySet<string>,
): CheckFailure[] {
  return error.issues
    .filter((issue) => !unknownKeys.has(String(issue.path[0])))
    .map((issue) => ({
      property: issue.path.length === 0 ? 'inputs' : issue.path.map(String).join('.'),
      reason: issue.message,
    }));
}
