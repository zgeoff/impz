import { expect, test } from 'bun:test';
import { collectTemplateLeftovers } from './collect-template-leftovers';

test.each<{ name: string; names: string[]; templateKeys: string[]; expected: string[] }>([
  {
    name: 'a folder that no row names',
    names: ['named', 'unnamed'],
    templateKeys: ['named'],
    expected: ['unnamed'],
  },
  {
    name: 'the work folder of a build and of a removal that a restart cut',
    names: ['.build-abandoned', '.gone-abandoned', 'unowned'],
    templateKeys: [],
    expected: ['.build-abandoned', '.gone-abandoned', 'unowned'],
  },
  {
    name: 'the shared placeholder drive',
    names: ['placeholder.ext4'],
    templateKeys: [],
    expected: [],
  },
])('it collects $name', (row) => {
  expect(
    collectTemplateLeftovers(row.names, { templateKeys: new Set(row.templateKeys) }),
  ).toStrictEqual(row.expected);
});
