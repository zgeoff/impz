import { ORPCError, ResponseError } from '@orpc/client';

interface StatusErrorOptions {
  readonly status: number;
  readonly message: string;
  readonly data?: unknown;
}

// The error of an answer that no oRPC link decoded, with the answer's status where a link puts it.
export function buildStatusError(
  code: string,
  options: Readonly<StatusErrorOptions>,
): ORPCError<string, unknown> {
  const response = { status: options.status, headers: {}, body: undefined };

  return new ORPCError(code, {
    message: options.message,
    data: options.data,
    cause: new ResponseError({ response }),
  });
}
