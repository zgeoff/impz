import { expect, test } from 'bun:test';
import { readOutput } from './read-output';

test('it keeps a character split across stdout frames together when stderr arrives between them', async () => {
  const chunks: string[] = [];

  const push = (bytes: Uint8Array) => {
    chunks.push(new TextDecoder().decode(bytes));
  };

  const stdout = new TransformStream<Uint8Array, Uint8Array>();

  const writer = stdout.writable.getWriter();
  const reading = readOutput(stdout.readable, push, push);

  await writer.write(Uint8Array.of(240, 159));

  await readOutput(new Blob(['!']).stream(), push, push);

  await writer.write(Uint8Array.of(152, 128));
  await writer.close();

  await reading;

  expect(chunks.join('')).toBe('!😀');
});
