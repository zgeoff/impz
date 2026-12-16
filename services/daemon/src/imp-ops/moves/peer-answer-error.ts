// A peer's answer that is no valid answer of the expected issuer. Its message holds the status and
// the reason, never a byte of the answer's body, which an unverified peer wrote.
export class PeerAnswerError extends Error {
  override name = 'PeerAnswerError';

  readonly status: number;

  constructor(status: number, message: string) {
    super(message);

    this.status = status;
  }
}
