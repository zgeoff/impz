import { expect, test } from 'bun:test';
import { createCallerLookup } from './create-caller-lookup';

test('it closes way-in registration when it starts resolving callers', async () => {
  const lookup = createCallerLookup<null>();

  await lookup.read(new Request('http://imp.test/rpc'), { listener: 'api', inProcess: null }, null);

  expect(() => {
    lookup.addWayIn(() => ({
      on: ['api'],
      authenticate: () => Promise.resolve({ kind: 'absent' }),
    }));
  }).toThrow('Caller lookup has already started.');
});
