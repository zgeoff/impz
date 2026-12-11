import { expect, test } from 'bun:test';
import { collectArtifactLeftovers } from './collect-artifact-leftovers';

test.each([
  {
    name: 'a staging of a running operation',
    keys: ['new-01a23d77-ae04-73ab-9ed9-a7fc5be64ef8'],
    live: { artifactKeys: [], open: ['01a23d77-ae04-73ab-9ed9-a7fc5be64ef8'] },
    expected: { staging: [], unknown: [] },
  },
  {
    name: 'the staging of a fetch whose operation runs',
    keys: ['fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64ef8-img-1'],
    live: { artifactKeys: [], open: ['01a23d77-ae04-73ab-9ed9-a7fc5be64ef8'] },
    expected: { staging: [], unknown: [] },
  },
  {
    name: 'the zfs-stream staging of a fetch whose operation runs',
    keys: ['fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64ef8-'],
    live: { artifactKeys: [], open: ['01a23d77-ae04-73ab-9ed9-a7fc5be64ef8'] },
    expected: { staging: [], unknown: [] },
  },
  {
    name: 'the zfs-stream staging of a fetch whose operation ended',
    keys: ['fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64efa-'],
    live: { artifactKeys: [], open: [] },
    expected: { staging: ['fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64efa-'], unknown: [] },
  },
  {
    name: 'a staging of an operation that ended',
    keys: [
      'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa',
      'fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64efa-img-1',
    ],
    live: { artifactKeys: [], open: ['01a23d77-ae04-73ab-9ed9-a7fc5be64ef8'] },
    expected: {
      staging: [
        'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa',
        'fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64efa-img-1',
      ],
      unknown: [],
    },
  },
  {
    name: 'a key that a row names',
    keys: ['img-1'],
    live: { artifactKeys: ['img-1'], open: [] },
    expected: { staging: [], unknown: [] },
  },
  {
    name: 'a key that no row names',
    keys: ['img-2'],
    live: { artifactKeys: ['img-1'], open: [] },
    expected: { staging: [], unknown: ['img-2'] },
  },
  {
    name: 'a key that reads as a staging and that a row names, of an operation that ended',
    keys: [
      'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efb',
      'fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64efb-img-1',
    ],
    live: {
      artifactKeys: [
        'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efb',
        'fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64efb-img-1',
      ],
      open: [],
    },
    expected: { staging: [], unknown: [] },
  },
  {
    name: 'a key that starts like a staging with no operation ID after it',
    keys: ['new-image'],
    live: { artifactKeys: ['new-image'], open: [] },
    expected: { staging: [], unknown: [] },
  },
])('#collectArtifactLeftovers sorts $name', (row) => {
  const live = {
    artifactKeys: new Set(row.live.artifactKeys),
    openOperationIds: new Set(row.live.open),
  };

  expect(collectArtifactLeftovers(row.keys, live)).toStrictEqual(row.expected);
});
