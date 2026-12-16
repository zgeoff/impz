import { expect, test } from 'bun:test';
import { collectSleepStageLeftovers } from './collect-sleep-stage-leftovers';

test.each<{ name: string; entries: [string, string[]][]; expected: string[] }>([
  {
    name: 'a stage of a running operation',
    entries: [['imp-a', [`new-01a23d77-ae04-73ab-9ed9-a7fc5be64ef8`]]],
    expected: [],
  },
  {
    name: 'a stage of an operation that ended',
    entries: [['imp-a', [`new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa`]]],
    expected: [`imp-a/new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa`],
  },
  {
    name: 'the files of a sleep and a name that is no stage',
    entries: [
      [
        'imp-a',
        ['vmstate', 'mem', 'new-image', `fetch-01a23d77-ae04-73ab-9ed9-a7fc5be64efa-img-1`],
      ],
    ],
    expected: [],
  },
  {
    name: 'a stage of each imp',
    entries: [
      ['imp-a', [`new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa`]],
      ['imp-b', [`new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa`]],
    ],
    expected: [
      `imp-a/new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa`,
      `imp-b/new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa`,
    ],
  },
])('#collectSleepStageLeftovers sorts $name', (row) => {
  const live = { openOperationIds: new Set(['01a23d77-ae04-73ab-9ed9-a7fc5be64ef8']) };

  expect(collectSleepStageLeftovers(new Map(row.entries), live)).toStrictEqual(row.expected);
});
