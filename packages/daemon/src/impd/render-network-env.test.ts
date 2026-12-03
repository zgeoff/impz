import { expect, test } from 'bun:test';
import { renderNetworkEnv } from './render-network-env';

// host/scripts/setup-net.sh keeps no default of its own, so these are the ones it uses
test("it renders impd's defaults for the network setup when nothing sets them", () => {
  expect(renderNetworkEnv({})).toBe(
    'IMP_SUBNET=10.66.0.0/16\nIMP_BROKER_PORT=7081\nIMP_EGRESS_DNS_PORT=7053\nIMP_HOST_TCP_PORTS=\nIMP_GUEST_NETNS=false\n',
  );
});

test('it renders the subnet and the ports the environment sets', () => {
  expect(
    renderNetworkEnv({
      IMP_SUBNET: '10.70.0.0/16',
      IMP_BROKER_PORT: '7181',
      IMP_EGRESS_DNS_PORT: '7153',
    }),
  ).toBe(
    'IMP_SUBNET=10.70.0.0/16\nIMP_BROKER_PORT=7181\nIMP_EGRESS_DNS_PORT=7153\nIMP_HOST_TCP_PORTS=\nIMP_GUEST_NETNS=false\n',
  );
});

test('it renders the host TCP ports in the order the environment lists them', () => {
  expect(renderNetworkEnv({ IMP_HOST_TCP_PORTS: '9418, 8080' })).toBe(
    'IMP_SUBNET=10.66.0.0/16\nIMP_BROKER_PORT=7081\nIMP_EGRESS_DNS_PORT=7053\nIMP_HOST_TCP_PORTS=9418,8080\nIMP_GUEST_NETNS=false\n',
  );
});

test('it renders the guest namespace setting the environment turns on', () => {
  expect(renderNetworkEnv({ IMP_GUEST_NETNS: 'true' })).toBe(
    'IMP_SUBNET=10.66.0.0/16\nIMP_BROKER_PORT=7081\nIMP_EGRESS_DNS_PORT=7053\nIMP_HOST_TCP_PORTS=\nIMP_GUEST_NETNS=true\n',
  );
});

test.each([
  ['a port out of range', '9418,70000'],
  ['port 0', '0'],
  ['a name', 'git'],
  ['a decimal', '94.18'],
  ['a duplicate', '9418,9418'],
  ['the broker port', '9418,7081'],
  ['the resolver port', '7053'],
  ['a missing entry', '9418,,8080'],
  ['a lone comma', ','],
])('it refuses host TCP ports with %s, naming the setting', (_name, value) => {
  expect(() => renderNetworkEnv({ IMP_HOST_TCP_PORTS: value })).toThrow('IMP_HOST_TCP_PORTS');
});

test('it refuses a host port that is the changed broker port', () => {
  expect(() => renderNetworkEnv({ IMP_BROKER_PORT: '9418', IMP_HOST_TCP_PORTS: '9418' })).toThrow(
    'IMP_HOST_TCP_PORTS lists port 9418, which is IMP_BROKER_PORT',
  );
});

test('it reads an empty setting as unset', () => {
  expect(renderNetworkEnv({ IMP_BROKER_PORT: '' })).toBe(
    'IMP_SUBNET=10.66.0.0/16\nIMP_BROKER_PORT=7081\nIMP_EGRESS_DNS_PORT=7053\nIMP_HOST_TCP_PORTS=\nIMP_GUEST_NETNS=false\n',
  );
});

test('it rejects a broker port out of range', () => {
  expect(() => renderNetworkEnv({ IMP_BROKER_PORT: '70000' })).toThrow();
});

test('it runs as impd --network-env, from the settings in its environment', () => {
  const result = Bun.spawnSync(
    [process.execPath, new URL('../main.ts', import.meta.url).pathname, '--network-env'],
    { env: { PATH: process.env['PATH'] ?? '', IMP_BROKER_PORT: '7181' } },
  );

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout:
      'IMP_SUBNET=10.66.0.0/16\nIMP_BROKER_PORT=7181\nIMP_EGRESS_DNS_PORT=7053\nIMP_HOST_TCP_PORTS=\nIMP_GUEST_NETNS=false\n',
  });
});

// the entrypoint runs this before tailscale-up.sh, so a setting that needs the joined
// tailnet must not stop it
test('it runs as impd --network-env with tailnet names on, before the host joins the tailnet', () => {
  const result = Bun.spawnSync(
    [process.execPath, new URL('../main.ts', import.meta.url).pathname, '--network-env'],
    { env: { PATH: process.env['PATH'] ?? '', IMP_TAILNET_NAMES: '1' } },
  );

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout:
      'IMP_SUBNET=10.66.0.0/16\nIMP_BROKER_PORT=7081\nIMP_EGRESS_DNS_PORT=7053\nIMP_HOST_TCP_PORTS=\nIMP_GUEST_NETNS=false\n',
  });
});
