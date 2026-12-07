import type { AnySchema } from '@orpc/contract';

// A contract definition lists every schema its builder was given for one side.
export function findOnlySchema(
  schemas: readonly AnySchema[] | undefined,
  procedure: string,
): AnySchema | undefined {
  if (schemas !== undefined && schemas.length > 1) {
    throw new Error(`${procedure} stacks ${schemas.length} schemas on one side`);
  }

  return schemas?.[0];
}
