import { expect, test } from 'bun:test';
import { buildStubFetch, requestUrl } from './build-stub-fetch';

test('it answers each call from the respond function and records the call', async () => {
  const send = buildStubFetch((input) => new Response(`answer for ${requestUrl(input)}`));

  const response = await send('https://stub.test/one', { method: 'POST' });
  const text = await response.text();

  expect(text).toBe('answer for https://stub.test/one');
  expect(send).toHaveBeenCalledExactlyOnceWith('https://stub.test/one', { method: 'POST' });
});
