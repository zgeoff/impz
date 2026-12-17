// the socket codes Bun's fetch gives a connection that a peer's restart drops or refuses
const OUTAGE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT']);

// deep enough for any wrapping the fetch adds, and an end for a cause that names itself
const CAUSE_DEPTH_MAX = 8;

export function isPeerOutage(error: unknown): boolean {
  let current = error;

  for (let depth = 0; depth < CAUSE_DEPTH_MAX && current instanceof Error; depth += 1) {
    if ('code' in current && typeof current.code === 'string' && OUTAGE_CODES.has(current.code)) {
      return true;
    }

    current = current.cause;
  }

  return false;
}
