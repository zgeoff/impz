import { expect, mock, test } from 'bun:test';
import { SYSTEM_FEATURES } from '@impz/api';
import { network } from '@impz/shared/test-utils/network';
import { HttpResponse, http } from 'msw';
import { createRpcClient } from './create-rpc-client';

test('it calls a procedure under the base path with the bearer token', async () => {
  const received = mock<(path: string, authorization: string | null) => void>();

  network.use(
    http.post('http://impd.test/imp/rpc/system/features', (info) => {
      received(new URL(info.request.url).pathname, info.request.headers.get('authorization'));

      return HttpResponse.json({ json: { version: '2.4.1', features: SYSTEM_FEATURES } });
    }),
  );

  const rpc = createRpcClient({ url: 'http://impd.test/imp/', token: 'root-token' });

  await rpc.system.features();

  expect(received).toHaveBeenCalledExactlyOnceWith('/imp/rpc/system/features', 'Bearer root-token');
});

test('it sends no authorization header without a token', async () => {
  const received = mock<(authorization: string | null) => void>();

  network.use(
    http.post('http://impd.test/rpc/system/features', (info) => {
      received(info.request.headers.get('authorization'));

      return HttpResponse.json({ json: { version: '2.4.1', features: SYSTEM_FEATURES } });
    }),
  );

  await createRpcClient({ url: 'http://impd.test', token: null }).system.features();

  expect(received).toHaveBeenCalledExactlyOnceWith(null);
});

test('it rejects a plain-text error answer as an ORPCError with its status', () => {
  network.use(
    http.post(
      'http://impd.test/rpc/system/features',
      () => new HttpResponse('down', { status: 503 }),
    ),
  );

  const rpc = createRpcClient({ url: 'http://impd.test', token: 'root-token' });

  expect(rpc.system.features()).rejects.toMatchObject({
    code: 'UNEXPECTED_ANSWER',
    cause: { response: { status: 503 } },
    message: 'impd answered with 503',
  });
});

test('it passes impd’s own JSON error through as oRPC reads it', () => {
  network.use(
    http.post('http://impd.test/rpc/system/features', () =>
      HttpResponse.json(
        { json: { defined: false, code: 'UNAUTHORIZED', message: 'Unauthorized' } },
        { status: 401 },
      ),
    ),
  );

  const rpc = createRpcClient({ url: 'http://impd.test', token: 'wrong' });

  expect(rpc.system.features()).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    cause: { response: { status: 401 } },
  });
});

test('it sends the call through a fetch the caller gives', async () => {
  const sent = mock<(path: string) => void>();

  const sendRpcRequest = (request: Request) => {
    sent(new URL(request.url).pathname);

    return Promise.resolve(
      Response.json({ json: { version: '2.4.1', features: SYSTEM_FEATURES } }),
    );
  };

  const rpc = createRpcClient({
    url: 'http://in-process.test',
    token: null,
    fetch: sendRpcRequest,
  });

  await rpc.system.features();

  expect(sent).toHaveBeenCalledExactlyOnceWith('/rpc/system/features');
});

test('it rejects a redirect that a browser hides, in place of an empty output', async () => {
  const hiddenRedirect = Object.defineProperties(new Response(null), {
    type: { value: 'opaqueredirect' },
    status: { value: 0 },
  });

  const rpc = createRpcClient({
    url: 'http://in-process.test',
    token: 'root-token',
    fetch: () => Promise.resolve(hiddenRedirect),
  });

  const failure: unknown = await rpc.system.features().then(
    () => null,
    (error: unknown) => error,
  );

  expect(failure).toMatchObject({
    code: 'UNEXPECTED_ANSWER',
    message: 'impd answered with a redirect',
    cause: { response: { status: 0 } },
  });
});

test('it calls a procedure with the query string of the base url', async () => {
  const received = mock<(url: string) => void>();

  network.use(
    http.post('http://impd.test/prefix/rpc/system/features', (info) => {
      received(info.request.url);

      return HttpResponse.json({ json: { version: '2.4.1', features: SYSTEM_FEATURES } });
    }),
  );

  const rpc = createRpcClient({ url: 'http://impd.test/prefix?route=blue', token: 'root-token' });

  await rpc.system.features();

  expect(received).toHaveBeenCalledExactlyOnceWith(
    'http://impd.test/prefix/rpc/system/features?route=blue',
  );
});

test('it rejects a redirect with its status, and sends the token to no other host', async () => {
  const redirected = mock<(authorization: string | null) => void>();

  network.use(
    http.post('http://impd.test/rpc/system/features', () =>
      HttpResponse.json(
        { json: { version: '2.4.1', features: SYSTEM_FEATURES } },
        { status: 307, headers: { location: 'http://other.test/rpc/system/features' } },
      ),
    ),
    http.post('http://other.test/rpc/system/features', (info) => {
      redirected(info.request.headers.get('authorization'));

      return HttpResponse.json({ json: { version: '2.4.1', features: SYSTEM_FEATURES } });
    }),
  );

  const rpc = createRpcClient({ url: 'http://impd.test', token: 'root-token' });

  const failure: unknown = await rpc.system.features().then(
    () => null,
    (error: unknown) => error,
  );

  expect(failure).toMatchObject({
    code: 'UNEXPECTED_ANSWER',
    message: 'impd answered with 307',
    cause: { response: { status: 307 } },
  });

  expect(redirected).not.toHaveBeenCalled();
});
