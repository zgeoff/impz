import { expect, test } from 'bun:test';
import * as z from 'zod';
import { collectLenientObjects } from './collect-lenient-objects';

test('it accepts a strict object', () => {
  const schema = z.strictObject({ name: z.string() });

  expect(collectLenientObjects(schema)).toStrictEqual([]);
});

test.each([
  ['a plain object', z.object({ name: z.string() })],
  ['a loose object', z.looseObject({ name: z.string() })],
  ['an object with a string catchall', z.object({}).catchall(z.string())],
])('it reports %s', (_name, schema) => {
  expect(collectLenientObjects(schema)).toStrictEqual(['$']);
});

test.each([
  ['a field', (inner: z.ZodObject) => z.strictObject({ inner }), '$.inner'],
  ['an optional', (inner: z.ZodObject) => inner.optional(), '$'],
  ['a nullable', (inner: z.ZodObject) => inner.nullable(), '$'],
  ['a default', (inner: z.ZodObject) => inner.default({}), '$'],
  ['a readonly', (inner: z.ZodObject) => inner.readonly(), '$'],
  ['an array', (inner: z.ZodObject) => z.array(inner), '$[]'],
  ['a union', (inner: z.ZodObject) => z.union([z.string(), inner]), '$|1'],
  ['a record', (inner: z.ZodObject) => z.record(z.string(), inner), '$.<value>'],
  ['a tuple', (inner: z.ZodObject) => z.tuple([z.string(), inner]), '$[1]'],
  ['an intersection', (inner: z.ZodObject) => z.intersection(z.strictObject({}), inner), '$&right'],
  ['a lazy schema', (inner: z.ZodObject) => z.lazy(() => inner), '$'],
  [
    'a discriminated union',
    (inner: z.ZodObject) => z.discriminatedUnion('kind', [inner.extend({ kind: z.literal('a') })]),
    '$|0',
  ],
  [
    'a pipe',
    (inner: z.ZodObject) =>
      z
        .string()
        .transform(() => ({}))
        .pipe(inner),
    '$',
  ],
])('it finds a plain object inside %s', (_name, wrap, location) => {
  const inner = z.object({});

  expect(collectLenientObjects(wrap(inner))).toStrictEqual([location]);
});

test('it refuses what a strict object extends to', () => {
  const schema = z.strictObject({ name: z.string() }).extend({ age: z.number() });

  expect(collectLenientObjects(schema)).toStrictEqual([]);
});

test('it stops at a schema that contains itself', () => {
  const node: z.ZodType = z.strictObject({
    child: z.lazy(() => node).optional(),
    meta: z.object({}),
  });

  expect(collectLenientObjects(node)).toStrictEqual(['$.meta']);
});
