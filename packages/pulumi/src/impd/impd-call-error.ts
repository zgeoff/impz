export class ImpdCallError extends Error {
  override name = 'ImpdCallError';

  readonly code: string;

  constructor(procedure: string, code: string, message: string) {
    super(`impd refused ${procedure} with ${code}: ${message}`);

    this.code = code;
  }
}
