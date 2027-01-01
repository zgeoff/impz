import { expect, test } from 'bun:test';
import { text } from 'node:stream/consumers';
import { buildStubDialHandler } from './build-stub-dial-handler';

test('it answers everything the client sent once the client ends, then ends', async () => {
  const dial = buildStubDialHandler((asked) => `got ${asked}`);

  const server = await dial({ imp: 'box', port: 5432, path: null });

  server.write('hel');
  server.end('lo');

  const answer = await text(server);

  expect(answer).toBe('got hello');
});
