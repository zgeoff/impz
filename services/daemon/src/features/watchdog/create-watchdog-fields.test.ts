import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { FilesID, ImpID } from '../../core/tables/types';
import { createWatchdogFields } from './create-watchdog-fields';

test('it shows the ID of the kept files on the imp in an event, and on no other', async () => {
  const cedar = toTagged<ImpID>('cedar-id');
  const pine = toTagged<ImpID>('pine-id');

  const fields = createWatchdogFields({
    readKept: () => Promise.resolve(new Map([[cedar, toTagged<FilesID>('watchdog-one')]])),
    readSilentSince: () => null,
    readImps: (ids) =>
      Promise.resolve(ids.map((id) => ({ id, state: 'sleeping' as const, vmID: null }))),
  });

  const shown = await fields.readEvent([cedar, pine]);

  expect([...shown]).toStrictEqual([
    [cedar, { keptMemory: toTagged<FilesID>('watchdog-one') }],
    [pine, {}],
  ]);
});
