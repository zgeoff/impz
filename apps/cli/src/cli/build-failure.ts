import {
  ExecError,
  MissingFeatureError,
  ORPCError,
  OperationError,
  UnknownProcedureError,
  formatValidationIssues,
  readErrorStatus,
} from '@impz/client';
import { isRecord } from '@zgeoff/std';
import { RefusedError } from './refused-error';
import { formatError } from './run-action';
import { UnavailableError } from './unavailable-error';
import { UsageError } from './usage-error';

export interface Failure {
  readonly kind: 'refused' | 'usage' | 'unavailable' | 'bug';
  readonly code?: string;
  readonly message: string;
  readonly data?: unknown;
}

const UNAVAILABLE_EXEC_CODES: ReadonlySet<string> = new Set([
  'UNREACHABLE',
  'RESTARTING',
  'CONNECTION_CLOSED',
  'DETACHED',
]);

// Sorts an error as @zgeoff/orpc-cli does, whose README gives the rows. The first that matches wins.
export function buildFailure(error: unknown): Failure {
  const message = formatError(error);

  if (error instanceof UsageError) {
    return { kind: 'usage', message };
  }

  if (error instanceof RefusedError) {
    return { kind: 'refused', code: error.code, message };
  }

  if (error instanceof OperationError) {
    return { kind: 'refused', code: error.code, message: error.message };
  }

  if (error instanceof MissingFeatureError || error instanceof UnknownProcedureError) {
    return { kind: 'refused', code: 'MISSING_FEATURE', message };
  }

  if (error instanceof ORPCError) {
    return buildCallFailure(error);
  }

  if (error instanceof ExecError) {
    return UNAVAILABLE_EXEC_CODES.has(error.code)
      ? { kind: 'unavailable', message }
      : { kind: 'refused', code: error.code, message };
  }

  if (error instanceof UnavailableError || isConnectionError(error)) {
    return { kind: 'unavailable', message };
  }

  const fileCode = findFileErrorCode(error);

  return fileCode === null
    ? { kind: 'bug', message }
    : { kind: 'refused', code: fileCode, message };
}

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
]);

const UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

function buildCallFailure(error: Readonly<ORPCError<string, unknown>>): Failure {
  const code = String(error.code);

  if (code === 'BAD_REQUEST') {
    return { kind: 'usage', message: `${error.message}${formatValidationIssues(error.data)}` };
  }

  const data = error.data;

  const refusal: Failure = {
    kind: 'refused',
    code,
    message: error.message,
    ...(data !== undefined && { data }),
  };

  if (error.defined) {
    return refusal;
  }

  const status = readErrorStatus(error) ?? 0;

  if (UNAVAILABLE_CODES.has(code) || UNAVAILABLE_STATUSES.has(status)) {
    return { kind: 'unavailable', message: error.message };
  }

  return status >= 400 && status < 500 ? refusal : { kind: 'bug', message: formatError(error) };
}

// the codes Bun and Node give an error when no server answers
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
]);

function isConnectionError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }

  const cause = error['cause'];

  return (
    error['name'] === 'TimeoutError' ||
    [error['code'], isRecord(cause) ? cause['code'] : undefined].some(
      (code) => typeof code === 'string' && CONNECTION_CODES.has(code),
    )
  );
}

// a local file that is missing or closed to this user, such as the source of a copy
function findFileErrorCode(error: unknown): string | null {
  return isRecord(error) &&
    typeof error['syscall'] === 'string' &&
    typeof error['code'] === 'string'
    ? error['code']
    : null;
}
