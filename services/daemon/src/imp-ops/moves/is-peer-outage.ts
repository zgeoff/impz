// the socket codes Bun's fetch gives a connection that a peer's restart drops or refuses
const OUTAGE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT']);

export function isPeerOutage(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if ('code' in error && typeof error.code === 'string' && OUTAGE_CODES.has(error.code)) {
    return true;
  }

  return isPeerOutage(error.cause);
}
