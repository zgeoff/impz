import { expect, test } from 'bun:test';
import * as z from 'zod';
import { formatValidationIssues } from './format-validation-issues';

test('it names a field that no member of a union defines', () => {
  const schema = z.union([
    z.strictObject({ ref: z.string() }),
    z.strictObject({ imp: z.string(), tag: z.string() }),
  ]);

  const issues = schema.safeParse({ ref: 'alpine', extra: true }).error?.issues;

  expect(formatValidationIssues({ issues })).toBe(' (Unrecognized key: "extra")');
});

test('it keeps the type error of the union member that defines every field it was sent', () => {
  const schema = z.union([
    z.strictObject({ ref: z.string() }),
    z.strictObject({ imp: z.string(), tag: z.string() }),
  ]);

  const issues = schema.safeParse({ ref: 7 }).error?.issues;

  expect(formatValidationIssues({ issues })).toBe(
    ' (ref: Invalid input: expected string, received number)',
  );
});

test('it puts the path of a nested union before its member issue', () => {
  const source = z.union([
    z.strictObject({ ref: z.string() }),
    z.strictObject({ imp: z.string(), tag: z.string() }),
  ]);

  const schema = z.strictObject({ source });
  const issues = schema.safeParse({ source: { ref: 7 } }).error?.issues;

  expect(formatValidationIssues({ issues })).toBe(
    ' (source.ref: Invalid input: expected string, received number)',
  );
});

test('it gives an empty string for data that holds no issues', () => {
  expect(formatValidationIssues({ reason: 'other' })).toBe('');
});

test('it keeps a multi-line message to one line', () => {
  const data = { issues: [{ code: 'custom', message: 'first line\nsecond line', path: [] }] };

  expect(formatValidationIssues(data)).toBe(' (first line second line)');
});

test('it gives an empty string for a path key it cannot print', () => {
  const data = {
    issues: [{ code: 'custom', message: 'refused', path: [{ key: { toString: null } }] }],
  };

  expect(formatValidationIssues(data)).toBe('');
});

test('it cuts a long message to 200 characters', () => {
  const data = { issues: [{ code: 'custom', message: 'x'.repeat(500), path: [] }] };

  expect(formatValidationIssues(data)).toBe(` (${'x'.repeat(200)})`);
});
