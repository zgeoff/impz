import { ORPCError, ResponseError } from '@orpc/client';

interface StatusErrorOptions {
  readonly status: number;
  readonly message: string;
}

// The error of an answer that no oRPC link decoded, with the answer's status where a link puts it.
export function buildStatusError(
  code: string,
  options: Readonly<StatusErrorOptions>,
): ORPCError<string, undefined> {
  const response = { status: options.status, headers: {}, body: undefined };

  return new ORPCError(code, {
    message: options.message,
    cause: new ResponseError({ response }),
  });
}
