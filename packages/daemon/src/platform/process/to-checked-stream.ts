import type { ReadableStreamDefaultReader } from 'node:stream/web';
import type { StreamedCommand } from './create-stream-runner';

interface Running {
  readonly command: StreamedCommand;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
}

// The stdout of a command as a body that starts at its first read, ends once the command exits zero,
// and errors when it exits otherwise, so a reader never takes a cut output for the whole. A cancel
// stops the command at once, even while a read is pending or the command is still starting.
export function toCheckedStream(start: () => Promise<StreamedCommand>): ReadableStream<Uint8Array> {
  const state: { opening: Promise<Running> | null; isCancelled: boolean } = {
    opening: null,
    isCancelled: false,
  };

  const open = async (): Promise<Running> => {
    const command = await start();

    return { command, reader: command.stdout.getReader() };
  };

  return new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        state.opening ??= open();

        const running = await state.opening;

        if (state.isCancelled) {
          return;
        }

        const next = await running.reader.read();

        // a cancel ends the pending read, and the command's exit is the cancel's to wait for
        if (state.isCancelled) {
          return;
        }

        if (next.done === true) {
          await running.command.done;

          controller.close();

          return;
        }

        controller.enqueue(next.value);
      },
      cancel: async () => {
        state.isCancelled = true;

        if (state.opening === null) {
          return;
        }

        // a command whose handle arrives after the cancel stops here too
        const running = await state.opening;

        try {
          await running.reader.cancel();
        } finally {
          await running.command.stop();
        }
      },
    },

    // no read ahead, so the command starts at the first read
    { highWaterMark: 0 },
  );
}
