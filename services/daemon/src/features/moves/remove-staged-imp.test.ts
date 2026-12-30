import { expect, test } from 'bun:test';
import { buildClaimToken } from '../../core/claims/build-claim-token';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { removeStagedImp } from './remove-staged-imp';

test('it logs and throws a failed removal, so the undo that called it runs again', async () => {
  const logs = captureImpdLogs();

  const removing = removeStagedImp(
    {
      claims: { buildToken: (key) => buildClaimToken('moves', key) },
      imps: { destroyImpId: () => Promise.reject(new Error('the disk is busy')) },
    },
    { id: 'imp-1', name: 'dev' },
    'ticket-1',
  );

  await expect(removing).rejects.toThrow('the disk is busy');

  expect(logs).toSatisfyAny((line: string) =>
    line.includes('a failed receive left the imp: the disk is busy'),
  );
});

test('it removes the staged imp of the ticket it names', async () => {
  const removed: (string | undefined)[][] = [];

  await removeStagedImp(
    {
      claims: { buildToken: (key) => buildClaimToken('moves', key) },
      imps: {
        destroyImpId: (id, kind, token) => {
          removed.push([id, kind, token]);

          return Promise.resolve();
        },
      },
    },
    { id: 'imp-1', name: 'dev' },
    'ticket-1',
  );

  expect(removed).toStrictEqual([
    ['imp-1', undefined, buildClaimToken('moves', 'arriving/ticket-1')],
  ]);
});
