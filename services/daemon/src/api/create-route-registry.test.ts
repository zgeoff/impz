import { expect, mock, test } from 'bun:test';
import { createRouteRegistry } from './create-route-registry';
import type { HttpRoute, RequestFacts } from './types';

function setupTest(): HttpRoute {
  const text = 'catalog';
  const respond = () => Promise.resolve(new Response(text));

  return {
    path: '/catalog',
    on: ['api'],
    answersWithin: { seconds: 1 },
    handle: respond,
  };
}

test.each([
  ['/catalog', '/catalog'],
  ['/catalog', '/catalog/'],
  ['/catalog/*', '/catalog/item'],
  ['/catalog/:item', '/catalog/:id'],
  ['/catalog/:item', '/catalog/data'],
  ['/catalog/item', '/catalog/*'],
])('it rejects %s and %s on the same listener', (first, second) => {
  const route = setupTest();
  const firstOwner = { name: 'pine', routes: [{ ...route, path: first }] };
  const secondOwner = { name: 'fir', routes: [{ ...route, path: second }] };

  expect(() => createRouteRegistry([firstOwner, secondOwner])).toThrow(
    /api: fir .* overlaps pine/u,
  );
});

test('it rejects a duplicate listener on a single route', () => {
  const route = setupTest();
  const duplicate: HttpRoute = { ...route, on: ['api', 'api'] };

  expect(() => createRouteRegistry([{ name: 'pine', routes: [duplicate] }])).toThrow(/api: pine/u);
});

test('it rejects an HTTP route and socket on the same path', () => {
  const route = setupTest();

  const socket = {
    path: route.path,
    on: route.on,
    answersWithin: route.answersWithin,
    accept: () => Promise.resolve(),
  };

  expect(() => createRouteRegistry([{ name: 'pine', routes: [route, socket] }])).toThrow(
    /api: pine/u,
  );
});

test('it serves the same path for separate owners on different listeners', () => {
  const route = setupTest();
  const second: HttpRoute = { ...route, on: ['public'] };

  const registry = createRouteRegistry([
    { name: 'fir', routes: [route] },
    { name: 'pine', routes: [second] },
  ]);

  expect(registry.find('api', route.path)).toBe(route);
  expect(registry.find('public', route.path)).toBe(second);
});

test.each([
  ['api', '/health'],
  ['api', '/rpc/new'],
  ['api', '/rpcorphan'],
  ['api', '/ui/help'],
  ['api', '/move/send/status'],
  ['api', '/move/set/blob/654'],
  ['api', '/mcp'],
  ['public', '/mcp'],
  ['public', '/oauth2/token'],
  ['public', '/.well-known/oauth-authorization-server'],
  ['public', '/login'],
] as const)(
  'it reserves %s %s for the existing server',
  (listener: RequestFacts['listener'], path: string) => {
    const route = setupTest();
    const handler: HttpRoute = { ...route, path, on: [listener] };

    expect(() => createRouteRegistry([{ name: 'pine', routes: [handler] }])).toThrow(
      /pine .* overlaps/u,
    );
  },
);

test.each(['', 'x', '//x', '/../rpc', '/x?y', '/x/*/y'])('it refuses invalid route %s', (path) => {
  const route = setupTest();

  expect(() => createRouteRegistry([{ name: 'pine', routes: [{ ...route, path }] }])).toThrow(
    /Invalid route/u,
  );
});

test('it reserves the root of the public listener for the existing OAuth transport', () => {
  const route: HttpRoute = { ...setupTest(), path: '/', on: ['public'] };

  expect(() => createRouteRegistry([{ name: 'catalog', routes: [route] }])).toThrow(
    /public: catalog .*public OAuth/u,
  );
});

test('it refuses a protected socket on a listener that cannot authenticate the upgrade', () => {
  const route = {
    path: '/catalog',
    on: ['api', 'public'],
    requiresCaller: true,
    answersWithin: { hours: 1 },
    accept: () => null,
  } as const;

  expect(() => createRouteRegistry([{ name: 'fir', routes: [route] }])).toThrow(
    'Only the API listener authenticates a caller',
  );
});

test('it refuses an HTTP route that needs a caller on a listener that knows none', () => {
  const route: HttpRoute = {
    path: '/catalog',
    on: ['public'],
    requiresCaller: true,
    answersWithin: { seconds: 1 },
    handle: mock(() => Promise.resolve(new Response('catalog'))),
  };

  expect(() => createRouteRegistry([{ name: 'fir', routes: [route] }])).toThrow(
    'Only the API listener authenticates a caller',
  );
});

test('it reserves an upgrade path for the part that declares it', () => {
  const handler = { ...setupTest(), path: '/exec' };

  const socket = {
    path: '/exec',
    on: ['api'],
    answersWithin: { hours: 24 },
    upgrade: () => Promise.resolve(null),
    disconnect: () => {},
  } as const;

  expect(() =>
    createRouteRegistry([
      { name: 'commands', routes: [socket] },
      { name: 'pine', routes: [handler] },
    ]),
  ).toThrow('api: pine /exec overlaps commands /exec');
});
