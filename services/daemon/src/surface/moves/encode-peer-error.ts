import type { ORPCError } from '@orpc/server';

// An older source reads only the text under `error`.
export function encodePeerError(error: ORPCError<string, unknown>): unknown {
  return { ...error.toJSON(), error: error.message };
}
