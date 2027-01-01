import { expect, test } from 'bun:test';
import { createOpenCallHandler } from './create-open-call-handler';
import type { OpenCall } from './types';

test('it adds each cookie that a call sets to its answer', async () => {
  const calls = createOpenCallHandler((_request, call) => {
    call.setCookie('first=1');
    call.setCookie('second=2');

    return Promise.resolve(new Response('done'));
  });

  const response = await calls.respond(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin' },
    }),
  );

  expect(response?.headers.getSetCookie()).toStrictEqual(['first=1', 'second=2']);
});

test('it refuses a cookie on the answer to a page of another origin', async () => {
  const calls = createOpenCallHandler((_request, call) => {
    call.setCookie('first=1');

    return Promise.resolve(new Response('done'));
  });

  const answer = calls.respond(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { origin: 'http://evil.example' },
    }),
  );

  await expect(answer).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'cross-origin' });
});

test('it answers null for a path that no open call has', async () => {
  const calls = createOpenCallHandler(() => Promise.resolve(null));

  const response = await calls.respond(new Request('http://imp:7070/rpc/system/info'));

  expect(response).toBeNull();
});

test('it tells a call where its request came from', async () => {
  const seen: OpenCall['from'][] = [];

  const calls = createOpenCallHandler((_request, call) => {
    seen.push(call.from);

    return Promise.resolve(new Response('done'));
  });

  await calls.respond(
    new Request('http://imp:7070/rpc/auth/logout', {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
        cookie: 'imp_session=value',
      },
    }),
    '100.101.102.103',
  );

  expect(seen).toStrictEqual([
    {
      listener: 'api',
      path: '/rpc/auth/logout',
      host: null,
      hasAuthorization: false,
      bearer: null,
      sessionCookies: ['value'],
      takesCookies: true,
      isSameOrigin: true,
      isAmbientOrigin: true,
      isSecure: true,
      peerAddress: '100.101.102.103',
      inProcess: null,
    },
  ]);
});
