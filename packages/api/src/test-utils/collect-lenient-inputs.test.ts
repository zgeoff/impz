import { expect, test } from 'bun:test';
import { oc } from '@orpc/contract';
import * as z from 'zod';
import { NO_INPUT_LOCATION, collectLenientInputs } from './collect-lenient-inputs';

test('it names the procedure and the object of a plain object input', () => {
  const widget = z.object({ name: z.string() });

  const contract = {
    widgets: {
      add: oc.input(z.strictObject({ widget })),
      list: oc.input(z.strictObject({ limit: z.number() })),
    },
    ping: oc.input(z.object({})),
  };

  expect(collectLenientInputs(contract)).toStrictEqual([
    { procedure: 'widgets.add', location: '$.widget' },
    { procedure: 'ping', location: '$' },
  ]);
});

test('it names a procedure that has no input schema', () => {
  const contract = { ping: oc.output(z.object({})) };

  expect(collectLenientInputs(contract)).toStrictEqual([
    { procedure: 'ping', location: NO_INPUT_LOCATION },
  ]);
});

test('it reads an input that a procedure wraps in a union and an optional', () => {
  const strict = z.strictObject({ id: z.string() });
  const plain = z.object({ name: z.string() });
  const contract = { find: oc.input(z.union([strict, plain]).optional()) };

  expect(collectLenientInputs(contract)).toStrictEqual([{ procedure: 'find', location: '$|1' }]);
});
