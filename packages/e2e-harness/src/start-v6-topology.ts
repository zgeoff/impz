import { E2E_IMAGES } from './e2e-images';
import { instance, runChecked, runCommand, runDevScript, runInContainer } from './instance';
import { requireImp, runShellInImp } from './run-imp';

export interface V6Plan {
  readonly near: string;
  readonly far: string;
  readonly routed: string;
  readonly routerNear: string;
  readonly routerFar: string;

  readonly server: string;
  readonly serverOther: string;
}

// Three /64s of the documentation range per instance, so instances side by
// side never ask Docker for the same pool.
export function buildV6Plan(portOffset: number): V6Plan {
  const block = 0x6a + 3 * portOffset;
  const buildPrefix = (index: number) => `2001:db8:${(block + index).toString(16)}::`;
  const near = buildPrefix(0);
  const far = buildPrefix(1);

  return {
    near,
    far,
    routed: buildPrefix(2),
    routerNear: `${near}100`,
    routerFar: `${far}100`,
    server: `${far}200`,
    serverOther: `${far}201`,
  };
}

export function buildGuestIpv6(network: string, ipv4: string): string {
  const [firstOctet = 0, secondOctet = 0, thirdOctet = 0, fourthOctet = 0] = ipv4
    .split('.')
    .map(Number);

  return `${network}${((firstOctet << 8) | secondOctet).toString(16)}:${((thirdOctet << 8) | fourthOctet).toString(16)}`;
}

export function parseUlaNetwork(log: string): string {
  const found = /impd\.ipv6 (?<network>fd[\da-f:]+::)\/64, NAT66/v.exec(log)?.groups?.['network'];

  if (found === undefined) {
    throw new TypeError(`impd logged no NAT66 prefix:\n${log}`);
  }

  return found;
}

// A guest with namespaces on holds the inside link's /64; one with a host tap holds a /128.
export function parseGlobalAddress(addresses: string): string {
  const address = /inet6 (?<address>[\da-f:]+)\/(?:128|64)/v.exec(addresses)?.groups?.['address'];

  if (address === undefined) {
    throw new Error(`no global address in ${JSON.stringify(addresses)}`);
  }

  return address;
}

export function buildRaCounterTable(prefix: string): string {
  return `${prefix}ra`;
}

// The netdev ingress hook counts before any inet hook can drop the packets. The input hook, after
// the namespace's own chains, counts the advertisements and solicitations that it accepted.
export function buildRaCounterRuleset(table: string, tap: string): string {
  return [
    `table netdev ${table} {`,
    '  chain ingress {',
    `    type filter hook ingress device "${tap}" priority 0;`,
    '    icmpv6 type nd-router-advert counter',
    '    icmpv6 type nd-router-solicit counter',
    '  }',
    '}',
    `table inet ${table} {`,
    '  chain input {',
    '    type filter hook input priority filter + 10; policy accept;',
    `    iifname "${tap}" icmpv6 type nd-router-advert counter`,
    `    iifname "${tap}" icmpv6 type nd-router-solicit counter`,
    '  }',
    '}',
  ].join('\n');
}

export interface RaCounts {
  readonly adverts: number;
  readonly solicits: number;

  // the advertisements and solicitations that reached the namespace's input past its own chains
  readonly acceptedAdverts: number;
  readonly acceptedSolicits: number;
}

export interface RaCounterListings {
  readonly ingress: string;
  readonly input: string;
}

export function parseRaCounts(listings: Readonly<RaCounterListings>): RaCounts {
  return {
    adverts: parseCounter(listings.ingress, 'nd-router-advert'),
    solicits: parseCounter(listings.ingress, 'nd-router-solicit'),
    acceptedAdverts: parseCounter(listings.input, 'nd-router-advert'),
    acceptedSolicits: parseCounter(listings.input, 'nd-router-solicit'),
  };
}

export function parseSlotNetns(listing: string, slot: number): string | undefined {
  return listing
    .split('\n')
    .map((line) => line.split(/\s+/v)[0] ?? '')
    .find((netns) => netns.startsWith('imp-') && netns.endsWith(`-${String(slot)}`));
}

export interface V6Names {
  readonly near: string;
  readonly far: string;
  readonly router: string;
  readonly server: string;
}

export function buildV6Names(container: string): V6Names {
  return {
    near: `${container}-v6`,
    far: `${container}-v6far`,
    router: `${container}-v6-router`,
    server: `${container}-v6-server`,
  };
}

// Docker drops what is routed to a container from another bridge, which is
// the router's whole job here; unprotected lets it through.
const CREATE_NETWORK = [
  'docker',
  'network',
  'create',
  '--ipv6',
  '-o',
  'com.docker.network.bridge.gateway_mode_ipv6=nat-unprotected',
];

export async function stopV6Topology(): Promise<void> {
  const names = buildV6Names(instance.container);

  await runCommand(['docker', 'network', 'disconnect', '-f', names.near, instance.container]);
  await runCommand(['docker', 'rm', '-f', names.router, names.server]);
  await runCommand(['docker', 'network', 'rm', names.near, names.far]);
}

export async function startV6Topology(plan: Readonly<V6Plan>): Promise<void> {
  const names = buildV6Names(instance.container);

  await stopV6Topology();
  await runChecked([...CREATE_NETWORK, '--subnet', `${plan.near}/64`, names.near]);

  await runChecked([
    ...CREATE_NETWORK,
    '--subnet',
    `${plan.far}/64`,
    '-o',
    'com.docker.network.driver.mtu=1280',
    names.far,
  ]);

  await runChecked([
    'docker',
    'create',
    '--name',
    names.router,
    '--network',
    names.near,
    '--ip6',
    plan.routerNear,
    '--cap-add',
    'NET_ADMIN',
    '--sysctl',
    'net.ipv6.conf.all.forwarding=1',
    E2E_IMAGES.busybox,
    'sleep',
    'infinity',
  ]);

  await runChecked([
    'docker',
    'network',
    'connect',
    '--ip6',
    plan.routerFar,
    names.far,
    names.router,
  ]);

  await runChecked(['docker', 'start', names.router]);

  await runChecked([
    'docker',
    'run',
    '-d',
    '--name',
    names.server,
    '--network',
    names.far,
    '--ip6',
    plan.server,
    '--cap-add',
    'NET_ADMIN',
    E2E_IMAGES.busybox,
    'sh',
    '-c',
    buildServerScript(plan),
  ]);
}

function buildServerScript(plan: Readonly<V6Plan>): string {
  // The server sends what fits the far network but asks for full segments, as a
  // server on a wider link would, so the guest's segments must shrink on the way.
  const wideMss = 'mtu 1280 advmss 1440';

  return [
    'mkdir -p /www/cgi-bin',
    'echo v6-ok > /www/index.html',
    'head -c 2097152 /dev/zero > /www/big',
    String.raw`printf '#!/bin/sh\necho Content-Type: text/plain\necho\necho $REMOTE_ADDR\n' > /www/cgi-bin/peer`,
    String.raw`printf '#!/bin/sh\necho Content-Type: text/plain\necho\nwc -c\n' > /www/cgi-bin/upload`,
    'chmod +x /www/cgi-bin/peer /www/cgi-bin/upload',
    `ip -6 addr add ${plan.serverOther}/64 dev eth0`,
    `ip -6 route add ${plan.near}/64 via ${plan.routerFar} ${wideMss}`,
    `ip -6 route add ${plan.routed}/64 via ${plan.routerFar} ${wideMss}`,

    'httpd -p [::]:53 -h /www',
    'exec httpd -f -p [::]:80 -h /www',
  ].join(' && ');
}

export async function readV6HostAddress(): Promise<string> {
  const names = buildV6Names(instance.container);

  const address = await runChecked([
    'docker',
    'inspect',
    '-f',
    `{{(index .NetworkSettings.Networks "${names.near}").GlobalIPv6Address}}`,
    instance.container,
  ]);

  return address.trim();
}

export async function startV6Instance(plan: Readonly<V6Plan>, subnet6: string): Promise<void> {
  await runDevScript('reboot', instance, {
    IMP_DEV_NETWORK: buildV6Names(instance.container).near,

    // Wider than the far network, so only packet-too-big gets a full segment through.
    IMP_UPLINK_MTU: '1500',
    IMP_SUBNET6: subnet6,
  });

  await runInContainer(['ip', '-6', 'route', 'replace', `${plan.far}/64`, 'via', plan.routerNear]);
}

export async function readGuestIpv6(name: string): Promise<string> {
  const addresses = await runShellInImp(name, 'ip -6 addr show dev eth0 scope global');

  return parseGlobalAddress(addresses);
}

// The address the world sees the slot at: the guest holds the inside link's address, which the
// namespace maps one to one to this one.
export async function readSlotIpv6(name: string, network: string): Promise<string> {
  const row = await requireImp(name);

  return buildGuestIpv6(network, row.ip);
}

// The guest's namespace, which holds its tap0 and drops a router advertisement before the veth.
export async function readImpNetns(name: string): Promise<string> {
  const row = await requireImp(name);
  const listed = await runInContainer(['ip', 'netns', 'list']);

  const netns = parseSlotNetns(listed.stdout, row.slot);

  if (netns === undefined) {
    throw new Error(
      `no namespace for slot ${String(row.slot)} in ${JSON.stringify(listed.stdout)}`,
    );
  }

  return netns;
}

// Each counter command runs in the namespace that holds the tap, where the guest's frames arrive.
function buildNetnsNft(netns: string, args: readonly string[]): readonly string[] {
  return ['ip', 'netns', 'exec', netns, 'nft', ...args];
}

export async function startRaCounter(table: string, tap: string, netns: string): Promise<void> {
  const listed = await runInContainer(buildNetnsNft(netns, ['list', 'table', 'netdev', table]));

  if (listed.exitCode === 0) {
    throw new Error(`nft table netdev ${table} is already there`);
  }

  const result = await runCommand(
    ['docker', 'exec', '-i', instance.container, ...buildNetnsNft(netns, ['-f', '-'])],
    {
      stdin: buildRaCounterRuleset(table, tap),
    },
  );

  if (result.exitCode !== 0) {
    throw new Error(`nft -f - exited ${String(result.exitCode)}: ${result.stderr.trim()}`);
  }
}

export async function stopRaCounter(table: string, netns: string): Promise<void> {
  await runInContainer(buildNetnsNft(netns, ['delete', 'table', 'netdev', table]));
  await runInContainer(buildNetnsNft(netns, ['delete', 'table', 'inet', table]));
}

export async function readRaCounts(table: string, netns: string): Promise<RaCounts> {
  return parseRaCounts({
    ingress: await readCounterTable(netns, 'netdev', table),
    input: await readCounterTable(netns, 'inet', table),
  });
}

async function readCounterTable(netns: string, family: string, table: string): Promise<string> {
  const result = await runInContainer(buildNetnsNft(netns, ['list', 'table', family, table]));

  if (result.exitCode !== 0) {
    throw new Error(`nft list table ${family} ${table}: ${result.stderr.trim()}`);
  }

  return result.stdout;
}

export async function readHostRouting(): Promise<string> {
  const result = await runInContainer([
    'sh',
    '-c',
    'ip -6 route; ip -6 addr show scope global; sysctl net.ipv6.conf.all.accept_ra net.ipv6.conf.default.accept_ra',
  ]);

  return result.stdout;
}

// What a guest's advertisement could change in its own namespace: the routes and addresses there.
export async function readNetnsRouting(netns: string): Promise<string> {
  const result = await runInContainer([
    'ip',
    'netns',
    'exec',
    netns,
    'sh',
    '-c',
    'ip -6 route && ip -6 addr show scope global',
  ]);

  if (result.exitCode !== 0) {
    throw new Error(`the routes of ${netns}: ${result.stderr.trim()}`);
  }

  return result.stdout;
}

function parseCounter(listing: string, type: string): number {
  const match = new RegExp(String.raw`${type} counter packets (?<n>\d+)`, 'v').exec(listing);

  const count = match?.groups?.['n'];

  if (count === undefined) {
    throw new Error(`no ${type} counter in ${JSON.stringify(listing)}`);
  }

  return Number(count);
}
