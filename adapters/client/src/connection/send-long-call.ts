import { ignoreRejection } from './ignore-rejection';
import { readWithoutIdleLimit } from './read-without-idle-limit';

export type StartTimer = (fire: () => void, durationMs: number) => () => void;

interface LongCall {
  readonly procedure: string;
  readonly deadlineMs: number;
  readonly startTimer?: StartTimer;
  readonly send: ((request: Request) => Promise<Response>) | null;
}

export async function sendLongCall(request: Request, call: Readonly<LongCall>): Promise<Response> {
  // One controller for both signals. Firefox 121–123 has no AbortSignal.any.
  request.signal.throwIfAborted();

  const limit = new AbortController();

  const expired = Promise.withResolvers<never>();

  const abort = (reason: unknown): void => {
    expired.reject(reason);
    limit.abort(reason);
  };

  const onCallerAbort = (): void => {
    abort(request.signal.reason);
  };

  const forget = (): void => {
    request.signal.removeEventListener('abort', onCallerAbort);
  };

  const cancel = (call.startTimer ?? startRealTimer)(() => {
    abort(
      new DOMException(
        `impd sent no answer to ${call.procedure} in ${formatDuration(call.deadlineMs)}`,
        'TimeoutError',
      ),
    );
  }, call.deadlineMs);

  request.signal.addEventListener('abort', onCallerAbort, { once: true });

  let streaming = false;

  try {
    const limited = new Request(request, { signal: limit.signal });

    const sent = call.send === null ? readWithoutIdleLimit(limited) : call.send(limited);

    const response = await Promise.race([readAnswer(sent, limit.signal), expired.promise]);

    if (
      response.body === null ||
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      return response;
    }

    const init = {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    };

    const pipe = new TransformStream<Uint8Array, Uint8Array>();

    const pumping = response.body.pipeTo(pipe.writable, { signal: limit.signal });

    const answer = new Response(pipe.readable, init);

    // Streams answer at the handshake. The caller may still leave while reading.
    if (response.headers.get('content-type')?.startsWith('text/event-stream') === true) {
      ignoreRejection(completeStream(pumping, forget), 'The reader receives a failed stream.');

      streaming = true;

      return answer;
    }

    // Wait through the last byte of a unary reply, including a custom transport.
    const complete = Promise.all([answer.arrayBuffer(), pumping]);

    const [bytes] = await Promise.race([complete, expired.promise]);

    return new Response(bytes, init);
  } finally {
    cancel();

    if (!streaming) {
      forget();
    }
  }
}

function startRealTimer(fire: () => void, durationMs: number): () => void {
  // Runtimes clamp a timer outside the signed 32-bit range to a single tick.
  const interval = Math.min(durationMs, 2_147_483_647);
  let cancelNext: (() => void) | undefined;

  const timer = setTimeout(() => {
    if (interval === durationMs) {
      fire();
    } else {
      cancelNext = startRealTimer(fire, durationMs - interval);
    }
  }, interval);

  return () => {
    clearTimeout(timer);
    cancelNext?.();
  };
}

function formatDuration(durationMs: number): string {
  if (durationMs % 3_600_000 === 0) {
    const hours = durationMs / 3_600_000;

    return hours === 1 ? 'an hour' : `${String(hours)} hours`;
  }

  const seconds = durationMs / 1000;

  return seconds === 1 ? 'a second' : `${String(seconds)} seconds`;
}

async function readAnswer(sent: Promise<Response>, signal: AbortSignal): Promise<Response> {
  const response = await sent;

  if (signal.aborted && response.body !== null) {
    ignoreRejection(
      response.body.cancel(signal.reason),
      'The caller already ended before the response arrived.',
    );
  }

  signal.throwIfAborted();

  return response;
}

async function completeStream(pumping: Promise<void>, forget: () => void): Promise<void> {
  try {
    await pumping;
  } finally {
    forget();
  }
}
