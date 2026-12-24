import type { Operation } from '@impz/api';
import { OperationError, waitForOperation } from '@impz/client';
import type { CommandIO } from '../cli/command-io';
import { toSignalExitCode } from '../cli/to-signal-exit-code';
import { CommandExitError } from '../cli/usage-error';
import type { ImpClient } from '../config/create-imp-client';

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
  client: Pick<ImpClient, 'operations'>,
  io: CommandIO,
  target: WaitTarget,
): Promise<Operation> {
  const interrupt = new AbortController();

  const onInterrupt = () => {
    interrupt.abort();
  };

  io.signals.on('SIGINT', onInterrupt);

  try {
    return await waitForOperation(client, target.id, {
      signal: interrupt.signal,
      onStep: (step) => {
        if (io.isStderrTerminal) {
          io.printError(`impz: ${step.name}`);
        }
      },
    });
  } catch (error) {
    if (error instanceof OperationError) {
      throw error;
    }

    const impz = target.host === null ? 'impz' : `impz --host ${target.host}`;
    const next = target.next === undefined ? '' : `, then ${impz} ${target.next}`;

    // impd goes on with the work, whatever ended the wait
    io.printError(
      `impz: the wait ended but the work goes on; run ${impz} operations wait ${target.id}${next}`,
    );

    if (interrupt.signal.aborted) {
      throw new CommandExitError(toSignalExitCode('SIGINT') ?? 1);
    }

    throw error;
  } finally {
    io.signals.off('SIGINT', onInterrupt);
  }
}
