import { expect, test } from 'bun:test';
import { ImpEventSchema } from '../schemas/imp-event-schema';
import { buildMockImp } from './build-mock-imp';
import { buildMockImpChanged } from './build-mock-imp-changed';

test('it builds a default imp change that the event schema accepts', () => {
  const event = buildMockImpChanged();

  expect(ImpEventSchema.parse(event)).toStrictEqual(event);
  expect(event.reason).toBe('booted');
});

test('it applies overrides on top of the defaults', () => {
  const imp = buildMockImp({ name: 'dev' });
  const event = buildMockImpChanged({ reason: 'woke', imp, seq: 7 });

  expect({ reason: event.reason, imp: event.imp, seq: event.seq }).toStrictEqual({
    reason: 'woke',
    imp,
    seq: 7,
  });
});
