import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildStubPublicRoutes } from './build-stub-public-routes';

test('it answers each request with an open event stream', async () => {
  const routes = buildStubPublicRoutes();

  const answer = await routes.publicHttp(new Request('http://imp.test/mcp'), null);

  invariant(answer);

  expect({
    status: answer.response.status,
    type: answer.response.headers.get('content-type'),
    open: answer.response.body !== null,
  }).toStrictEqual({ status: 200, type: 'text/event-stream', open: true });
});

test('it records each request it took, in order', async () => {
  const routes = buildStubPublicRoutes();

  const first = new Request('http://imp.test/mcp', { method: 'POST' });
  const second = new Request('http://imp.test/mcp', { method: 'DELETE' });

  await routes.publicHttp(first, null);
  await routes.publicHttp(second, null);

  expect(routes.calls.map((call) => call.request)).toStrictEqual([first, second]);
});

test('it ends the work of a request only when the test ends it', async () => {
  const routes = buildStubPublicRoutes();

  const answer = await routes.publicHttp(new Request('http://imp.test/mcp'), null);

  const workEnd = answer?.workEnd;

  invariant(workEnd);

  const raced = await Promise.race([workEnd, Promise.resolve('open')]);

  const [call] = routes.calls;

  invariant(call);

  call.end();

  expect(raced).toBe('open');

  await expect(workEnd).toResolve();
});

test('it rejects each request with the failure it was given, and records none', async () => {
  const routes = buildStubPublicRoutes({ failure: new Error('the route broke') });
  const handled = routes.publicHttp(new Request('http://imp.test/mcp'), null);

  await expect(handled).rejects.toThrow(new Error('the route broke'));

  expect(routes.calls).toStrictEqual([]);
});

test('it names no socket route', () => {
  const routes = buildStubPublicRoutes();

  expect(routes.publicSocket(new Request('http://imp.test/exec'))).toBeNull();
});
