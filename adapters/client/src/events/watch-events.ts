import type { EventCursor, ImpContract, ImpEvent } from '@impz/api';
import { ORPCError } from '@orpc/client';
import pRetry, { AbortError } from 'p-retry';
import type { RetryContext } from 'p-retry';
import { readErrorStatus } from '../connection/read-error-status';
import { UnknownProcedureError } from '../connection/unknown-procedure-error';
import type { CallOptions } from '../types';
import { createEventFilter } from './create-event-filter';
import { pickNextCursor } from './pick-next-cursor';

interface DeclaredEvents {
  readonly events: {
    readonly stream: (
      input?: EventCursor,
      options?: CallOptions,
    ) => Promise<AsyncIterable<ImpEvent>>;
  };
}

interface OmittedEvents {
  readonly imps: unknown;
  readonly events?: never;
}

// a build without Events and operations has a client with no `events`
export type EventSource = 'events' extends keyof ImpContract ? DeclaredEvents : OmittedEvents;

export interface WatchReconnect {
  readonly delayMs: number;
  readonly shouldRetry?: (error: unknown) => boolean;
}

export interface WatchEventsOptions {
  readonly onEvent: (event: ImpEvent) => Promise<void> | void;

  // an imp ID, a name or project/name; left out, every imp
  readonly name?: string;
  readonly signal?: AbortSignal;
  readonly onOpen?: (attempt: number, cursor: Readonly<EventCursor>) => Promise<void> | void;
  readonly reconnect?: WatchReconnect;
}

export async function watchEvents(
  client: EventSource,
  options: Readonly<WatchEventsOptions>,
): Promise<void> {
  const source = requireEvents(client);
  const signal = options.signal;
  const reconnect = options.reconnect;
  const callOptions: CallOptions = signal === undefined ? {} : { signal };
  const position: { cursor: EventCursor } = { cursor: {} };
  const isDelivered = createEventFilter(options.name);

  const readStream = async (attempt: number): Promise<void> => {
    const input = position.cursor.after === undefined ? undefined : position.cursor;

    const stream = await source.stream(input, callOptions).catch((error: unknown) => {
      throw new StreamEndError(error);
    });

    const events = stream[Symbol.asyncIterator]();
    const reading = { done: false };

    try {
      await runCallback(() => options.onOpen?.(attempt, input ?? {}));

      for (;;) {
        const next = await events.next().catch((error: unknown) => {
          throw new StreamEndError(error);
        });

        if (next.done === true) {
          reading.done = true;
          throw new StreamEndError(null);
        }

        if (isDelivered(next.value)) {
          await runCallback(() => options.onEvent(next.value));
        }

        position.cursor = pickNextCursor(position.cursor, next.value);
      }
    } finally {
      if (!reading.done) {
        await disposeEvents(events);
      }
    }
  };

  const shouldRetry = (context: RetryContext): boolean => {
    const error = context.error;

    if (!(error instanceof StreamEndError) || error.reason === null) {
      return error instanceof StreamEndError;
    }

    return (
      reconnect?.shouldRetry?.(error.reason) ??
      isNotRefused(error.reason, readErrorStatus(error.reason))
    );
  };

  try {
    await (reconnect === undefined
      ? readStream(1)
      : pRetry(readStream, {
          retries: Number.POSITIVE_INFINITY,
          minTimeout: reconnect.delayMs,
          factor: 1,
          ...(signal !== undefined && { signal }),
          shouldRetry,
        }));
  } catch (error) {
    requireCleanEnd(error, signal);
  }
}

function requireEvents(client: DeclaredEvents | OmittedEvents): DeclaredEvents['events'] {
  if (client.events === undefined) {
    throw new UnknownProcedureError('events.stream');
  }

  return client.events;
}

class StreamEndError extends Error {
  override name = 'StreamEndError';

  readonly reason: unknown;

  constructor(reason: unknown) {
    const message = reason instanceof Error ? reason.message : 'the event stream ended';

    super(message);

    this.reason = reason;
  }
}

// p-retry's AbortError ends the retries at once.
async function runCallback(run: () => Promise<void> | void): Promise<void> {
  try {
    await run();
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));

    throw new AbortError(failure);
  }
}

async function disposeEvents(events: AsyncIterator<ImpEvent>): Promise<void> {
  try {
    await events.return?.();
  } catch {
    // the stream ended either way
  }
}

function isNotRefused(error: unknown, status: number | undefined): boolean {
  if (error instanceof UnknownProcedureError) {
    return false;
  }

  return !(error instanceof ORPCError) || status === undefined || status < 400 || status >= 500;
}

function requireCleanEnd(error: unknown, signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    return;
  }

  // p-retry unwraps a callback's throw, but without a reconnect no p-retry
  // runs.
  if (error instanceof AbortError) {
    throw error.originalError;
  }

  if (!(error instanceof StreamEndError)) {
    throw error;
  }

  if (error.reason instanceof Error) {
    throw error.reason;
  }

  if (error.reason !== null) {
    throw new Error('the event stream failed', { cause: error.reason });
  }
}
