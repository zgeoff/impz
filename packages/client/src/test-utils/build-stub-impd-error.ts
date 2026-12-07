import { IMP_ERRORS, IMP_ERROR_STATUS_MAP } from '@impz/api';
import { COMMON_ERROR_STATUS_MAP, ResponseError, createORPCErrorFromJson } from '@orpc/client';
import type { ORPCError } from '@orpc/client';

interface StubImpdErrorOptions {
  readonly status?: number;
  readonly message?: string;
  readonly data?: unknown;
}

const STATUS_MAP: Readonly<Record<string, number>> = {
  ...COMMON_ERROR_STATUS_MAP,
  ...IMP_ERROR_STATUS_MAP,
};

// The error a client throws for an error answer of impd: defined when the contract declares its
// code, with the answer's HTTP status on its cause.
export function buildStubImpdError(
  code: string,
  options: Readonly<StubImpdErrorOptions> = {},
): ORPCError<string, unknown> {
  const status =
    options.status ?? (Object.hasOwn(STATUS_MAP, code) ? STATUS_MAP[code] : 400) ?? 400;

  const response = { status, headers: {}, body: undefined };

  return createORPCErrorFromJson(
    {
      defined: Object.hasOwn(IMP_ERRORS, code),
      code,
      message: options.message ?? code,
      data: options.data,
    },
    { cause: new ResponseError({ response }) },
  );
}
