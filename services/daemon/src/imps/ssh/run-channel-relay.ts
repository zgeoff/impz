import type { Readable, Writable } from 'node:stream';
import { ignoreRejection } from '@zgeoff/std';
import type { ServerChannel } from 'ssh2';
import type { DialStream } from '../../vm/agent-client/dial-stream';

export interface ChannelSink {
  readonly write: (data: Uint8Array) => void;
  readonly drained: () => Promise<void>;
  readonly end: () => void;
}

export function startChannelInput(channel: Readable, sink: ChannelSink): void {
  const waitForDrain = async (): Promise<void> => {
    await sink.drained();

    channel.resume();
  };

  channel.on('data', (chunk: Buffer) => {
    sink.write(chunk);
    channel.pause();

    ignoreRejection(waitForDrain(), 'the drain only ever resolves');
  });

  channel.once('end', sink.end);
}

// ssh2 emits a channel's close once and never emits one for its stderr, so a write can't wait for the
// event itself
export function createCloseSignal(channel: ServerChannel): AbortSignal {
  const closed = new AbortController();

  channel.once('close', () => {
    closed.abort();
  });

  return closed.signal;
}

export async function writeToChannel(
  output: Writable,
  data: Uint8Array,
  closed: AbortSignal,
): Promise<void> {
  if (closed.aborted || output.write(data) || output.destroyed) {
    return;
  }

  await new Promise<void>((resolve) => {
    const stopWaiting = (): void => {
      output.off('drain', stopWaiting);
      closed.removeEventListener('abort', stopWaiting);

      resolve();
    };

    output.on('drain', stopWaiting);
    closed.addEventListener('abort', stopWaiting);
  });
}

export async function runChannelRelay(channel: ServerChannel, stream: DialStream): Promise<void> {
  const closed = createCloseSignal(channel);

  startChannelInput(channel, stream);

  channel.once('close', stream.close);

  try {
    for await (const event of stream.events()) {
      if (event.type === 'data') {
        await writeToChannel(channel, event.data, closed);
      } else {
        channel.eof();
      }
    }
  } finally {
    stream.close();
    channel.destroy();
  }
}
