import { readWithoutIdleLimit } from '@impz/client';
import type { StartTimer } from './types';

interface RequestDeadline {
  readonly delayMs: number;
  readonly buildError: () => Error;
}

interface LongRequestInit {
  readonly method: string;
  readonly redirect?: Request['redirect'];
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
}

interface LongRequestOptions {
  readonly deadline: RequestDeadline;
  readonly startTimer: StartTimer;
  readonly send?: (request: Request) => Promise<Response>;
}

export async function sendLongRequest(
  url: string,
  init: LongRequestInit,
  options: Readonly<LongRequestOptions>,
): Promise<Response> {
  const send = options.send ?? ((request: Request) => readWithoutIdleLimit(request));
  const deadline = options.deadline;

  const expiry = new AbortController();

  const expired = Promise.withResolvers<never>();

  const signal =
    init.signal === undefined ? expiry.signal : AbortSignal.any([init.signal, expiry.signal]);

  const cancel = options.startTimer(() => {
    const error = deadline.buildError();

    expiry.abort(error);
    expired.reject(error);
  }, deadline.delayMs);

  try {
    return await Promise.race([send(new Request(url, { ...init, signal })), expired.promise]);
  } finally {
    cancel();
  }
}
