import { expect, mock, onTestFinished, test } from 'bun:test';
import { ignoreRejection } from './ignore-rejection';

test('it leaves no rejection unhandled', async () => {
  const unhandled = mock<(reason: unknown) => void>();

  process.on('unhandledRejection', unhandled);

  onTestFinished(() => {
    process.off('unhandledRejection', unhandled);
  });

  ignoreRejection(Promise.reject(new Error('the tide is out')), 'the test drops it on purpose');

  // one turn of the event loop, after which an unhandled rejection is reported
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  expect(unhandled).not.toHaveBeenCalled();
});
