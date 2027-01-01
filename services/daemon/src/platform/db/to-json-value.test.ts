import { expect, test } from 'bun:test';
import { toJsonValue } from './to-json-value';

test('it drops each field that holds undefined, at any depth', () => {
  const value = toJsonValue({
    name: 'cedar',
    error: undefined,
    steps: { boot: 4, hook: undefined },
  });

  expect(value).toStrictEqual({ name: 'cedar', steps: { boot: 4 } });
});
