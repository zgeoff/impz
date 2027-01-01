import { expect, test } from 'bun:test';
import { findNameRefusal } from '../../impd/find-name-refusal';
import { pickRestoreWork } from './pick-restore-work';

test('it restores an imp that is not on the host', () => {
  const web = { id: 'imp-1', name: 'web', project: null, servicePorts: {} };

  expect(pickRestoreWork([web], [], findNameRefusal)).toStrictEqual({
    missing: [web],
    skipped: [],
    failed: [],
  });
});

test.each(['running', 'sleeping', 'stopped'] as const)(
  'it leaves alone an imp that is here and %s',
  (state) => {
    const web = { id: 'imp-1', name: 'web', project: null, servicePorts: {} };
    const here = { ...web, state, error: null };

    expect(pickRestoreWork([web], [here], findNameRefusal)).toStrictEqual({
      missing: [],
      skipped: ['web'],
      failed: [],
    });
  },
);

test('it leaves alone an imp that is here under another name, and names it as it is now', () => {
  const web = { id: 'imp-1', name: 'web', project: null, servicePorts: {} };
  const here = { ...web, name: 'site', state: 'stopped', error: null } as const;

  expect(pickRestoreWork([web], [here], findNameRefusal)).toStrictEqual({
    missing: [],
    skipped: ['site'],
    failed: [],
  });
});

test.each([
  [
    'error',
    'imp imp-1 is here in the error state (the disk is gone); if its restore never finished, remove it and run the restore again',
  ],
  ['creating', 'imp imp-1 is still being created'],
] as const)('it reports an imp that is here in the state %s, and keeps it', (state, reason) => {
  const web = { id: 'imp-1', name: 'web', project: null, servicePorts: {} };
  const here = { ...web, state, error: 'the disk is gone' };

  expect(pickRestoreWork([web], [here], findNameRefusal)).toStrictEqual({
    missing: [],
    skipped: [],
    failed: [{ imp: 'web', reason }],
  });
});

test('it reports an imp whose name another imp holds, and restores the rest', () => {
  const web = { id: 'imp-1', name: 'web', project: null, servicePorts: {} };
  const other = { ...web, id: 'imp-9', state: 'stopped', error: null } as const;
  const api = { ...web, id: 'imp-2', name: 'api' };

  expect(pickRestoreWork([web, api], [other], findNameRefusal)).toStrictEqual({
    missing: [api],
    skipped: [],
    failed: [{ imp: 'web', reason: 'an imp named web exists; restore it --as another name' }],
  });
});
