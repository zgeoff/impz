import { expect, test } from 'bun:test';
import { UNKNOWN, buildSecretValue } from '.';
import { parsePulumiValue } from './parse-pulumi-value';

test('it strips the secret wrapper at any depth', () => {
  const parsed = parsePulumiValue({
    token: buildSecretValue('dummy-token'),
    nested: [{ value: buildSecretValue('dummy-value') }],
  });

  expect(parsed).toStrictEqual({ token: 'dummy-token', nested: [{ value: 'dummy-value' }] });
});

test('it leaves an unknown value as the unknown marker', () => {
  expect(parsePulumiValue({ ref: { name: 'relay-key', generation: UNKNOWN } })).toStrictEqual({
    ref: { name: 'relay-key', generation: UNKNOWN },
  });
});

test('it reads an output value with no value as unknown, and one with a value as the value', () => {
  const signature = '4dabf18193072939515e22adb298388d';
  const output = 'd0e6a833031e9bbcd3f4e8bde6ca49a4';

  const parsed = parsePulumiValue({
    pending: { [signature]: output, dependencies: [] },
    known: { [signature]: output, value: 'dummy-known', dependencies: [] },
  });

  expect(parsed).toStrictEqual({ pending: UNKNOWN, known: 'dummy-known' });
});

test('it drops a property that holds null', () => {
  expect(parsePulumiValue({ name: 'relay-key', filter: null })).toStrictEqual({
    name: 'relay-key',
  });
});
