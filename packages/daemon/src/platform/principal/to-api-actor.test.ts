import { expect, test } from 'bun:test';
import { ApiActorSchema } from '@impz/api';
import { toApiActor } from './to-api-actor';

test.each(ApiActorSchema.options)('#toApiActor keeps the %s kind', (kind) => {
  expect(toApiActor(kind)).toBe(kind);
});

test.each(['host', 'imp'] as const)('#toApiActor refuses the %s kind', (kind) => {
  expect(() => toApiActor(kind)).toThrow();
});
