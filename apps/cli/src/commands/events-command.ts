import { procedureOwners } from '@impz/api';
import { ORPCError, UnknownProcedureError, readErrorStatus, watchEvents } from '@impz/client';
import type { EventSource as ClientEventSource, ImpEvent, ServerCheck } from '@impz/client';
import pRetry, { AbortError } from 'p-retry';
import { defineCommand } from '../cli/define-command';
import { RefusedError } from '../cli/refused-error';
import { runAction } from '../cli/run-action';
import { UnavailableError } from '../cli/unavailable-error';
import { buildSnapshotLines } from '../output/build-snapshot-lines';
import type { SnapshotLine } from '../output/build-snapshot-lines';
import { formatEvent } from '../output/format-event';

const MAX_FAILURES = 5;
const HEALTHY_MS = 10_000;
const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;

interface EventSource extends ClientEventSource {
  readonly checkServer: () => Promise<Pick<ServerCheck, 'clientVersion' | 'serverVersion'>>;
  readonly now: () => number;
  readonly wait: (durationMs: number) => Promise<void>;
  readonly warn: (line: string) => void;
}

/* @internal */
export async function printEvents(
  source: EventSource,
  name: string | null,
  print: (event: ImpEvent | SnapshotLine) => void,
): Promise<void> {
  const streak = { failures: 0 };

  const readUntilEnd = async (): Promise<void> => {
    const startedAt = source.now();

    const ended = await readStream(source, name, print);

    if (source.now() - startedAt >= HEALTHY_MS) {
      streak.failures = 0;
    }

    streak.failures += 1;

    if (streak.failures >= MAX_FAILURES) {
      throw new AbortError(
        new UnavailableError(
          `the event stream ended ${String(streak.failures)} times in a row: ${ended}`,
        ),
      );
    }

    throw new StreamEndedError(ended);
  };

  await pRetry(readUntilEnd, {
    retries: Number.POSITIVE_INFINITY,
    minTimeout: 0,
    shouldRetry: async (context) => {
      if (!(context.error instanceof StreamEndedError)) {
        return false;
      }

      const backoffMs = Math.min(FIRST_BACKOFF_MS * 2 ** (streak.failures - 1), MAX_BACKOFF_MS);

      source.warn(
        `impz: the event stream ended (${context.error.message}); reconnecting in ${String(backoffMs)}ms`,
      );

      await source.wait(backoffMs);

      return true;
    },
  });
}

class StreamEndedError extends Error {
  override name = 'StreamEndedError';
}

export const eventsCommand = defineCommand({
  name: 'events',
  description:
    'Follow impd: every imp, then each change, as one JSON object a line, or with --human one line of text',
  args: {
    name: {
      type: 'positional',
      description: 'imp: its ID, name or project/name (default: every imp)',
      required: false,
    },
  },
  run: (ctx) => {
    if (!Object.hasOwn(procedureOwners, 'events.stream')) {
      throw new RefusedError('MISSING_FEATURE', 'This impz build does not support events.');
    }

    return runAction(ctx.extensions.impz, (client) =>
      printEvents(
        {
          ...client,
          checkServer: () => client.checkServer(),
          now: ctx.extensions.impz.io.clock.now,
          wait: (durationMs) => ctx.extensions.impz.io.clock.sleep(durationMs),
          warn: (line) => {
            ctx.extensions.impz.io.printError(line);
          },
        },
        ctx.values.name ?? null,
        (event) => {
          ctx.extensions.impz.print(event, formatEvent);
        },
      ),
    );
  },
});

async function readStream(
  source: EventSource,
  name: string | null,
  print: (event: ImpEvent | SnapshotLine) => void,
): Promise<string> {
  try {
    await watchEvents(source, {
      ...(name !== null && { name }),
      onSnapshot: (_attempt, snapshot) => {
        for (const line of buildSnapshotLines(snapshot, new Date(source.now()))) {
          print(line);
        }
      },
      onEvent: (event) => {
        print(event);
      },
    });

    return 'impd closed it';
  } catch (error) {
    // an impd from before the stream has no such procedure
    if (isMissingStream(error)) {
      const check = await source.checkServer();

      throw new RefusedError(
        'MISSING_FEATURE',
        `impd ${check.serverVersion} has no event stream; upgrade it to ${check.clientVersion}`,
        { cause: error },
      );
    }

    const status = error instanceof ORPCError ? readErrorStatus(error) : undefined;

    if (status === undefined || status < 400 || status >= 500) {
      return error instanceof Error ? error.message : String(error);
    }

    throw error;
  }
}

// impd answers a path no procedure matches with a plain-text 404, and an
// oRPC router answers it with NOT_FOUND
function isMissingStream(error: unknown): boolean {
  return (
    error instanceof UnknownProcedureError ||
    (error instanceof ORPCError && readErrorStatus(error) === 404)
  );
}
