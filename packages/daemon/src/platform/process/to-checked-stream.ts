import type { StreamedCommand } from './create-stream-runner';

interface Running {
  readonly command: StreamedCommand;
  readonly chunks: AsyncIterator<Uint8Array>;
}

// The stdout of a command as a body that starts the command at its first read, ends only once the
// command exits zero, and errors when it exits otherwise, so a reader never takes a cut output for
// the whole. Cancelling the body stops the command.
export function toCheckedStream(start: () => Promise<StreamedCommand>): ReadableStream<Uint8Array> {
  const state: { running: Running | null } = { running: null };

  const begin = async (): Promise<Running> => {
    const command = await start();

    return { command, chunks: command.stdout[Symbol.asyncIterator]() };
  };

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      state.running ??= await begin();

      const next = await state.running.chunks.next();

      if (next.done === true) {
        await state.running.command.done;

        controller.close();

        return;
      }

      controller.enqueue(next.value);
    },
    cancel: async () => {
      await state.running?.chunks.return?.();
      await state.running?.command.stop();
    },
  });
}
