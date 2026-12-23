// The error a step throws to say why it failed in the code and message the operation keeps. The
// operation keeps any other error under one general code.
export class OperationStepError extends Error {
  override name = 'OperationStepError';

  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);

    this.code = code;
  }
}
