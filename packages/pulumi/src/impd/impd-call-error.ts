export class ImpdCallError extends Error {
  override name = 'ImpdCallError';

  readonly code: string;

  constructor(procedure: string, code: string) {
    super(`impd call failed: ${procedure} with ${code}`);

    this.code = code;
  }
}
