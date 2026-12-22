import { expect, test } from 'bun:test';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { removeStagedImp } from './remove-staged-imp';

test('it logs and throws a failed removal, so the undo that called it runs again', async () => {
  const logs = captureImpdLogs();

  const removing = removeStagedImp(
    { imps: { destroyStagedImp: () => Promise.reject(new Error('the disk is busy')) } },
    { id: 'imp-1', name: 'dev', ticketId: 'ticket-1' },
  );

  await expect(removing).rejects.toThrow('the disk is busy');

  await Promise.allSettled([removing]);

  expect(logs).toSatisfyAny((line: string) =>
    line.includes('a failed receive left the imp: the disk is busy'),
  );
});

test('it removes the staged imp of the ticket it names', async () => {
  const removed: (string | null)[][] = [];

  await removeStagedImp(
    {
      imps: {
        destroyStagedImp: (id, ticketId) => {
          removed.push([id, ticketId]);

          return Promise.resolve();
        },
      },
    },
    { id: 'imp-1', name: 'dev', ticketId: 'ticket-1' },
  );

  expect(removed).toStrictEqual([['imp-1', 'ticket-1']]);
});
