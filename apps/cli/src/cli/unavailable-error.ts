// No answer came from the host, so the same command may work later.
export class UnavailableError extends Error {
  override name = 'UnavailableError';
}
