import { expect, test } from 'bun:test';
import { HostKeySchema } from '../schemas/host-key-schema';
import { buildMockHostKey } from './build-mock-host-key';

test('it builds a key document that the schema accepts', () => {
  const key = buildMockHostKey();

  expect(HostKeySchema.safeParse(key).data).toStrictEqual(key);
});

test('it builds another key each time', () => {
  expect(buildMockHostKey().x).not.toBe(buildMockHostKey().x);
});

test('it applies overrides on top of the defaults', () => {
  const kid = 'host:ffffffffffffffffffffffffffffffff';

  expect(buildMockHostKey({ kid })).toMatchObject({ kid });
});
