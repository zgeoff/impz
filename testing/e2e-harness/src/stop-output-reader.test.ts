import { expect, test } from 'bun:test';
import { createTestBackground } from '@impz/daemon/test-utils/platform/create-test-background';
import { stopOutputReader } from './stop-output-reader';

test('it waits for a reader that still has output to take', async () => {
  const reader = createTestBackground();
  const lines: string[] = [];

  reader.run('read the output of the kiln', async () => {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    lines.push('the kiln is hot');
  });

  await stopOutputReader(reader);

  expect(lines).toStrictEqual(['the kiln is hot']);
});

test('it rejects and names a reader that never ends', async () => {
  const reader = createTestBackground();

  reader.run('read the output of the kiln', () => new Promise(() => {}));

  await expect(stopOutputReader(reader, 1)).rejects.toThrowWithMessage(
    Error,
    'still running after its child exited: read the output of the kiln',
  );
});
