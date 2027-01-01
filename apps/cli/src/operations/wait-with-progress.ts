import type { Operation } from '@impz/api';
import { OperationError, waitForOperation } from '@impz/client';
import type { CommandIO } from '../cli/command-io';
import { waitWithHint } from './wait-with-hint';

interface WaitTarget {
  readonly id: string;

  // the saved host that runs the operation, null for the default one
  readonly host: string | null;

  // a command that the caller would still have run after the wait
  readonly next?: string | undefined;
}

// Waits for an operation to end, and names each step on a terminal as it starts. Ctrl-C ends the
// wait, not the operation.
export async function waitWithProgress(
  client: Parameters<typeof waitForOperation>[0],
  io: CommandIO,
  target: WaitTarget,
): Promise<Operation> {
  const impz = target.host === null ? 'impz' : `impz --host ${target.host}`;
  const next = target.next === undefined ? '' : `, then ${impz} ${target.next}`;

  const ended = await waitWithHint(
    io,
    `the wait ended but the work goes on; run ${impz} operations wait ${target.id}${next}`,
    async (signal) => {
      try {
        return await waitForOperation(client, target.id, {
          signal,
          onStep: (step) => {
            if (io.isStderrTerminal) {
              io.printError(`impz: ${step.name}`);
            }
          },
        });
      } catch (error) {
        // work that failed has ended, so nobody waits for it again
        if (error instanceof OperationError) {
          return error;
        }

        throw error;
      }
    },
  );

  if (ended instanceof OperationError) {
    throw ended;
  }

  return ended;
}
