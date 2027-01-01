import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publicParts } from '@impz/api';
import { omitCommandsRegistration } from './omit-commands-registration';

function setupTest() {
  return {
    source: readFileSync(
      join(import.meta.dir, '../../../services/daemon/src/impd/create-guest-parts.ts'),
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

test('it rejects a use of the Commands wiring outside the removed registration', () => {
  const ctx = setupTest();
  const source = `${ctx.source}\nexport const surviving = createCommandDeps(core);\n`;

  expect(() => omitCommandsRegistration(source, ctx.registered)).toThrowWithMessage(
    Error,
    'Invariant failed: Surviving Commands binding: createCommandDeps',
  );
});
