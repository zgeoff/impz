// The request can't be done as asked. A script branches on `code`.
export class RefusedError extends Error {
  override name = 'RefusedError';

  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);

    this.code = code;
  }
}
