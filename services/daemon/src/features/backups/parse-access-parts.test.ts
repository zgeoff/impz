import { expect, test } from 'bun:test';
import { parseAccessParts } from './parse-access-parts';

test('it reads the secrets, the tokens and their keys', () => {
  const access = parseAccessParts({
    secrets: { files: [], value: [] },
    tokens: { files: [], value: { tokens: [], keys: [] } },
  });

  expect(access).toStrictEqual({ secrets: [], tokens: [], keys: [] });
});

test.each([
  { part: 'secrets', secrets: [{ name: 'npm', limit: 1 }], access: { tokens: [], keys: [] } },
  { part: 'access', secrets: [], access: { tokens: [], keys: [], limits: [] } },
])('it refuses the part $part with a field it does not know, and says to upgrade', (row) => {
  expect(() =>
    parseAccessParts({
      secrets: { files: [], value: row.secrets },
      tokens: { files: [], value: row.access },
    }),
  ).toThrow(`the part ${row.part} of the backup can't be read`);
});
