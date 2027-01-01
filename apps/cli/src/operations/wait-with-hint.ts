import type { CommandIO } from '../cli/command-io';
import { toSignalExitCode } from '../cli/to-signal-exit-code';
import { CommandExitError } from '../cli/usage-error';

// Waits for work that impd goes on with by itself. Ctrl-C ends the wait, not the work, and `hint`
// says how to find the work again after a wait that was cut.
export async function waitWithHint<T>(
  io: Pick<CommandIO, 'printError' | 'signals'>,
  hint: string,
  wait: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const interrupt = new AbortController();

  const onInterrupt = () => {
    interrupt.abort();
  };

  io.signals.on('SIGINT', onInterrupt);

  try {
    return await wait(interrupt.signal);
  } catch (error) {
    io.printError(`impz: ${hint}`);

    if (interrupt.signal.aborted) {
      throw new CommandExitError(toSignalExitCode('SIGINT') ?? 1);
    }

    throw error;
  } finally {
    io.signals.off('SIGINT', onInterrupt);
  }
}
