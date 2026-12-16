import { expect, test } from 'bun:test';
import { readPlacementArgs } from './read-placement-args';

test('#readPlacementArgs names nothing when given nothing', () => {
  expect(readPlacementArgs({})).toStrictEqual({});
});

test('#readPlacementArgs reads a project and each label', () => {
  expect(readPlacementArgs({ project: 'shop', label: ['tier=web', 'env=a.b'] })).toStrictEqual({
    project: 'shop',
    labels: { tier: 'web', env: 'a.b' },
  });
});

test.each([
  {
    title: 'an entry with no =',
    args: { label: ['tier'] },
    message: '--label tier: want KEY=VALUE',
  },
  {
    title: 'an entry with no key',
    args: { label: ['=web'] },
    message: '--label =web: want KEY=VALUE',
  },
  {
    title: 'a key given twice',
    args: { label: ['tier=web', 'tier=db'] },
    message: '--label tier is given twice',
  },
  { title: 'an empty value', args: { label: ['tier='] }, message: /^--label: a label value/v },
  {
    title: 'a project of two letters',
    args: { project: 'ab' },
    message: /^--project ab: must be/v,
  },
])('#readPlacementArgs refuses $title', (row) => {
  expect(() => readPlacementArgs(row.args)).toThrowWithMessage(Error, row.message);
});
