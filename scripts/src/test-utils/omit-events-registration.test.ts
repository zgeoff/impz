import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { omitEventsRegistration } from './omit-events-registration';

function setupTest() {
  return {
    source: readFileSync(
      join(import.meta.dir, '../../../services/daemon/src/impd/create-parts.ts'),
      'utf8',
    ),
  };
}

test('it retains unrelated imports and statements byte for byte', () => {
  const ctx = setupTest();
  const prefix = "import { join } from 'node:path';\n";
  const suffix = "\nexport const hello = 'world';\n";
  const omitted = omitEventsRegistration(ctx.source);

  expect(omitEventsRegistration(prefix + ctx.source + suffix)).toBe(prefix + omitted + suffix);
});

test('it rejects a second registration', () => {
  const ctx = setupTest();
  const source = `${ctx.source}\nexport const surviving = assembleEventsAndOperations();\n`;

  expect(() => omitEventsRegistration(source)).toThrowWithMessage(
    Error,
    /Unexpected Events and operations registration: .*"registrations":2/u,
  );
});

test('it rejects a use of the feature outside the removed registration', () => {
  const ctx = setupTest();
  const source = `${ctx.source}\nexport const surviving = createEventsAndOperations;\n`;

  expect(() => omitEventsRegistration(source)).toThrowWithMessage(
    Error,
    'Invariant failed: Surviving Events and operations binding: createEventsAndOperations',
  );
});
