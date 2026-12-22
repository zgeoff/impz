import { expect, test } from 'bun:test';
import { buildStubHostRoutes } from './build-stub-host-routes';

test('it reads no IPv4 networks by default', async () => {
  const routes = buildStubHostRoutes();

  await expect(routes.deps.readConnected4()).resolves.toStrictEqual([]);
});

test('it reads no IPv6 networks by default', async () => {
  const routes = buildStubHostRoutes();

  await expect(routes.deps.readConnected6()).resolves.toStrictEqual([]);
});

test('it reads no uplinks by default', async () => {
  const routes = buildStubHostRoutes();

  await expect(routes.deps.readUplinks()).resolves.toStrictEqual({ ipv4: [], ipv6: [] });
});

test('it reads the IPv4 networks it is given', async () => {
  const routes = buildStubHostRoutes({
    connected4: ['172.17.0.0/16', '172.17.0.2/32'],
    connected6: ['2001:db8:a::/64'],
  });

  await expect(routes.deps.readConnected4()).resolves.toStrictEqual([
    '172.17.0.0/16',
    '172.17.0.2/32',
  ]);
});

test('it reads the IPv6 networks it is given', async () => {
  const routes = buildStubHostRoutes({
    connected4: ['172.17.0.0/16', '172.17.0.2/32'],
    connected6: ['2001:db8:a::/64'],
  });

  await expect(routes.deps.readConnected6()).resolves.toStrictEqual(['2001:db8:a::/64']);
});

test('it reads the uplinks it is given', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: ['eth1'] } });

  await expect(routes.deps.readUplinks()).resolves.toStrictEqual({
    ipv4: ['eth0'],
    ipv6: ['eth1'],
  });
});

test('it rejects each route read with the failure it is given', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  routes.failUplinks('ip -4 route show default exited 1');

  await expect(routes.deps.readUplinks()).rejects.toThrowWithMessage(
    Error,
    'ip -4 route show default exited 1',
  );
});

test('it reads the uplinks again once restored', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  routes.failUplinks('ip -4 route show default exited 1');
  routes.restoreUplinks();

  await expect(routes.deps.readUplinks()).resolves.toStrictEqual({ ipv4: ['eth0'], ipv6: [] });
});
