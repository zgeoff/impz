import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publicParts } from '@impz/api';
import { omitCommandsRegistration } from './omit-commands-registration';

function setupTest() {
  return {
    source: readFileSync(
      join(import.meta.dir, '../../../services/daemon/src/impd/create-parts.ts'),
      'utf8',
    ),
    registered: Object.hasOwn(publicParts, 'commands'),
  };
}

test('it retains unrelated imports and statements byte for byte', () => {
  const ctx = setupTest();
  const prefix = "import { join } from 'node:path';\n";
  const suffix = "\nexport const hello = 'world';\n";
  const omitted = omitCommandsRegistration(ctx.source, ctx.registered);

  expect(omitCommandsRegistration(prefix + ctx.source + suffix, ctx.registered)).toBe(
    prefix + omitted + suffix,
  );
});

test.each([
  ['parseImpRef(value)', 'Surviving Commands binding: parseImpRef'],
  ['core.programRuntime', 'Surviving Commands driver: programRuntime'],
  ["core['sendToAgent']", 'Surviving Commands driver: sendToAgent'],
])('it rejects %s outside the removed registration', (wiring, message) => {
  const ctx = setupTest();
  const source = `${ctx.source}\nexport const surviving = ${wiring};\n`;
  const failure = `Invariant failed: ${message}`;

  expect(() => omitCommandsRegistration(source, ctx.registered)).toThrowWithMessage(Error, failure);
});
