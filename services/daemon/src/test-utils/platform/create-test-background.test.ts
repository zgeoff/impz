import { expect, mock, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createTestBackground } from './create-test-background';

test('it passes on the failure of the work', async () => {
  const onError = mock<(error: unknown) => void>();

  const failure = new Error('the kiln went out');

  createTestBackground(onError).run('fire the pots', () => Promise.reject(failure));

  await waitFor(() => {
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure, 'fire the pots');
  });
});

test('it fails a run whose work fails, unless the test takes the failure', async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { createTestBackground } from ${JSON.stringify(`${import.meta.dir}/create-test-background`)};
createTestBackground().run('fire the pots', () => Promise.reject(new Error('the kiln went out')));`,
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );

  const [stderr, exitCode] = await Promise.all([child.stderr.text(), child.exited]);

  expect({ stderr, exitCode }).toStrictEqual({
    stderr: expect.stringContaining('error: the kiln went out'),
    exitCode: 1,
  });
});
