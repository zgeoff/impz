import { expect, test } from 'bun:test';
import { buildRefused } from '../../../core/tables/refused';
import { waitForOpen } from './wait-for-open';

test('it gives what the open gave', async () => {
  const opened = await waitForOpen(Promise.resolve('a stream'));

  expect(opened).toBe('a stream');
});

test('it throws for a refused open', async () => {
  const opening = waitForOpen(Promise.resolve(buildRefused('MOVING', 'try again')));

  await expect(opening).rejects.toThrow();
});
