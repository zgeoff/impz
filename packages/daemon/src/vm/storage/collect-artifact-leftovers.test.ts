import { expect, test } from 'bun:test';
import { collectArtifactLeftovers } from './collect-artifact-leftovers';

test.each([
  {
    name: 'a staging of a running operation',
    keys: ['new-aa11'],
    live: { artifactKeys: [], open: ['aa11'] },
    expected: { staging: [], unknown: [] },
  },
  {
    name: 'a staging of an operation that ended',
    keys: ['new-bb22', 'fetch-bb22-img-1'],
    live: { artifactKeys: [], open: ['aa11'] },
    expected: { staging: ['new-bb22', 'fetch-bb22-img-1'], unknown: [] },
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
    name: 'a staging key that a row names, of an operation that ended',
    keys: ['new-cc33'],
    live: { artifactKeys: ['new-cc33'], open: [] },
    expected: { staging: ['new-cc33'], unknown: [] },
  },
])('#collectArtifactLeftovers sorts $name', (row) => {
  const live = {
    artifactKeys: new Set(row.live.artifactKeys),
    openOperationIds: new Set(row.live.open),
  };

  expect(collectArtifactLeftovers(row.keys, live)).toStrictEqual(row.expected);
});
