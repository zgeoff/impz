import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { openTestLog } from './open-test-log';

test('it opens the log that is there, cut back to its count', async () => {
  const root = createTempDir('imp-test-log-');
  const directory = join(root.path, 'log');

  const first = await openTestLog(directory);

  await first.append(new TextEncoder().encode('abc'));
  await first.commit();
  await first.append(new TextEncoder().encode('de'));

  first.abandon();

  const log = await openTestLog(directory);

  expect(log.readMeta().segments).toStrictEqual([{ start: 0, length: 3 }]);

  log.abandon();
});
