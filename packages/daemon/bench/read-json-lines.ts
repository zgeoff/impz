// Reads a stream one JSON line at a time, and skips each line that is not JSON, such as a log
// line. The bench's processes talk to each other this way, over stdin and stdout.
export function readJsonLines(stream: ReadableStream<Uint8Array>) {
  const lines = readLines(stream);

  return {
    readNext: async (): Promise<unknown> => {
      for (;;) {
        const next = await lines.next();

        if (next.done === true) {
          throw new Error('the stream ended before it gave a JSON line');
        }

        if (next.value.startsWith('{')) {
          const parsed: unknown = JSON.parse(next.value);

          return parsed;
        }
      }
    },
  };
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();

  let rest = '';

  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });

    const parts = rest.split('\n');

    rest = parts.pop() ?? '';
    yield* parts;
  }

  if (rest !== '') {
    yield rest;
  }
}
