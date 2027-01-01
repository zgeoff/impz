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

// Sorts an error as @zgeoff/orpc-cli does, whose README gives the rows, but for an impd that is
// stopping. The first that matches wins.
export function buildFailure(error: unknown): Failure {
  const message = formatError(error);

  if (error instanceof UsageError) {
    return { kind: 'usage', message };
  }

  if (error instanceof RefusedError) {
    return { kind: 'refused', code: error.code, message };
  }

  if (error instanceof OperationError) {
    return error.code === 'BAD_REQUEST'
      ? { kind: 'usage', message: error.message }
      : buildCodedFailure(error.code, error.message);
  }

  if (error instanceof MissingFeatureError || error instanceof UnknownProcedureError) {
    return { kind: 'refused', code: 'MISSING_FEATURE', message };
  }

  if (error instanceof ORPCError) {
    return buildCallFailure(error);
  }

  if (error instanceof ExecError) {
    return buildCodedFailure(error.code, message);
  }

  if (error instanceof UnavailableError || isConnectionError(error)) {
    return { kind: 'unavailable', message };
  }

  const fileCode = findFileErrorCode(error);

  return fileCode === null
    ? { kind: 'bug', message }
    : { kind: 'refused', code: fileCode, message };
}

// the codes of an answer that never came, or of an impd that can't serve a call now
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'UNREACHABLE',
  'RESTARTING',
  'CONNECTION_CLOSED',
  'DETACHED',
]);

// impd failed inside, or sent what this impz can't read
const BUG_CODES: ReadonlySet<string> = new Set(['INTERNAL_SERVER_ERROR', 'BAD_MESSAGE']);

function buildCodedFailure(code: string, message: string): Failure {
  if (UNAVAILABLE_CODES.has(code)) {
    return { kind: 'unavailable', message };
  }

  return BUG_CODES.has(code) ? { kind: 'bug', message } : { kind: 'refused', code, message };
}

const UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

function buildCallFailure(error: Readonly<ORPCError<string, unknown>>): Failure {
  const code = error.code;

  if (code === 'BAD_REQUEST') {
    return { kind: 'usage', message: `${error.message}${formatValidationIssues(error.data)}` };
  }

  // the file that the user sent is wrong, and the message has the step and its last lines
  if (code === 'BUILD_FAILED') {
    return { kind: 'usage', message: error.message };
  }

  // ahead of the declared errors: impd declares SERVICE_UNAVAILABLE for the calls it gets as it stops
  if (UNAVAILABLE_CODES.has(code)) {
    return { kind: 'unavailable', message: error.message };
  }

  const refusal: Failure = { kind: 'refused', code, message: error.message };

  // the contract says what a declared error's data holds; anything else stays off stderr
  if (error.defined) {
    const data = error.data;

    return { ...refusal, ...(data !== undefined && { data }) };
  }

  const status = readErrorStatus(error) ?? 0;

  if (UNAVAILABLE_STATUSES.has(status)) {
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
