// the socket codes Bun's fetch gives a connection that a peer's restart drops or refuses
const OUTAGE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT']);

export function isPeerOutage(error: unknown): boolean {
  const seen = new Set<unknown>();

  let current = error;

  while (current instanceof Error && !seen.has(current)) {
    if ('code' in current && typeof current.code === 'string' && OUTAGE_CODES.has(current.code)) {
      return true;
    }

    seen.add(current);

    current = current.cause;
  }

  return false;
}
