import { expect, test } from 'bun:test';
import { buildMockZfsEntry } from '../../../test-utils/vm/build-mock-zfs-entry';
import { pickReceivedDatasetRefusal } from './pick-received-dataset-refusal';

test('it passes the staging dataset with one child and its base snapshot', () => {
  const names = [
    'tank/artifacts/fetch-op-',
    'tank/artifacts/fetch-op-/md-1',
    'tank/artifacts/fetch-op-/md-1@base',
  ];

  const entries = names.map((name) =>
    buildMockZfsEntry({ name, type: name.includes('@') ? 'snapshot' : 'filesystem' }),
  );

  expect(
    pickReceivedDatasetRefusal(
      entries,
      'tank/artifacts/fetch-op-',
      'tank/artifacts/fetch-op-/md-1',
    ),
  ).toBeNull();
});

test.each([
  [
    'a child dataset',
    ['tank/artifacts/fetch-op-/md-1/inner', 'tank/artifacts/fetch-op-/md-1@base'],
    /left the datasets \[tank\/artifacts\/fetch-op-\/md-1, tank\/artifacts\/fetch-op-\/md-1\/inner\]/v,
  ],
  [
    'a second snapshot',
    ['tank/artifacts/fetch-op-/md-1@base', 'tank/artifacts/fetch-op-/md-1@later'],
    /left the snapshots/v,
  ],
  ['no base snapshot', ['tank/artifacts/fetch-op-/md-1@other'], /left the snapshots/v],
  [
    'a snapshot of the staging dataset',
    ['tank/artifacts/fetch-op-/md-1@base', 'tank/artifacts/fetch-op-@base'],
    /left the snapshots/v,
  ],
])('it refuses %s', (_label, extra, refusal) => {
  const names = ['tank/artifacts/fetch-op-', 'tank/artifacts/fetch-op-/md-1', ...extra];

  const entries = names.map((name) =>
    buildMockZfsEntry({ name, type: name.includes('@') ? 'snapshot' : 'filesystem' }),
  );

  expect(
    pickReceivedDatasetRefusal(
      entries,
      'tank/artifacts/fetch-op-',
      'tank/artifacts/fetch-op-/md-1',
    ),
  ).toMatch(refusal);
});
