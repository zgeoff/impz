import { expect, test } from 'bun:test';
import * as z from 'zod';
import { contractBase } from './contract-base';
import { findOnlySchema } from './find-only-schema';

test('it returns the one schema of a side', () => {
  const schema = z.object({ name: z.string() });
  const procedure = contractBase.input(schema);

  expect(findOnlySchema(procedure['~orpc'].inputSchemas, 'notes.archive')).toBe(schema);
});

test('it returns undefined for a side with no schema', () => {
  const procedure = contractBase.output(z.string());

  expect(findOnlySchema(procedure['~orpc'].inputSchemas, 'notes.list')).toBeUndefined();
});

test('it throws, naming the procedure, for a side that stacks two schemas', () => {
  const procedure = contractBase
    .input(z.object({ name: z.string() }))
    .input(z.object({ force: z.boolean() }));

  expect(() => findOnlySchema(procedure['~orpc'].inputSchemas, 'notes.archive')).toThrowWithMessage(
    Error,
    'notes.archive stacks 2 schemas on one side',
  );
});
