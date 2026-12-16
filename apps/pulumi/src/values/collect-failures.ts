import type * as z from 'zod';

export interface CheckFailure {
  readonly property: string;
  readonly reason: string;
}

// Turns the issues of a failed parse into check failures. An issue on a property whose value is
// unknown in a preview is not a failure yet. A field the resource does not define is a failure of
// its own property. Zod's messages never hold the input.
export function collectFailures(
  error: z.ZodError,
  unknownKeys: ReadonlySet<string>,
): CheckFailure[] {
  return error.issues
    .filter((issue) => !unknownKeys.has(String(issue.path[0])))
    .flatMap((issue) =>
      issue.code === 'unrecognized_keys'
        ? issue.keys.map((key) => ({
            property: [...issue.path, key].map(String).join('.'),
            reason: 'is not an input of this resource',
          }))
        : [
            {
              property: issue.path.length === 0 ? 'inputs' : issue.path.map(String).join('.'),
              reason: issue.message,
            },
          ],
    );
}
