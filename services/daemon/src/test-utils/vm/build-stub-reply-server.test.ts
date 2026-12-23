import { expect, test } from 'bun:test';
import { text } from 'node:stream/consumers';
import { buildStubReplyServer } from './build-stub-reply-server';

test('it answers the whole request once the request has ended', async () => {
  const server = buildStubReplyServer((asked) => `got ${asked}`);

  server.write('hel');
  server.end('lo');

  const reply = await text(server);

  expect(reply).toBe('got hello');
});
