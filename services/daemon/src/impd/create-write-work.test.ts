import { expect, test } from 'bun:test';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createImpdBackground, createWriteWork, stopBackground } from './create-write-work';

test('it logs work that rejects instead of leaving the rejection unhandled', async () => {
  const logs = captureImpdLogs();
  const writeWork = createWriteWork();

  writeWork.run('sync the names', () =>
    Promise.reject(new Error('driver has already been destroyed')),
  );

  await writeWork.stop(1000);

  expect(logs).toStrictEqual([
    'WARNING impd.events could not follow a database write: driver has already been destroyed',
  ]);
});

test('#createImpdBackground warns of a failure with the label of its work', async () => {
  const logs = captureImpdLogs();
  const background = createImpdBackground();

  background.run('water the seedlings', () => Promise.reject(new Error('the hose split')));

  await background.stop(1000);

  expect(logs).toStrictEqual([
    'WARNING impd.background water the seedlings failed: the hose split',
  ]);
});

test('#stopBackground warns of the work that its wait leaves unfinished', async () => {
  const logs = captureImpdLogs();

  await stopBackground(
    {
      stop: () => Promise.resolve({ unfinished: ['water the seedlings', 'turn the compost'] }),
    },
    1000,
  );

  expect(logs).toStrictEqual([
    'WARNING impd.stop going on with work unfinished: water the seedlings, turn the compost',
  ]);
});
