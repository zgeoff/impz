import { runCommand } from '@impz/process-bun';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import * as z from 'zod';
import { deriveSlotAddress, parseSubnet } from '../../core/drivers/network/derive-slot-address';
import { GUEST_LINK } from '../../core/drivers/network/guest-link';
import { createNetnsDevices } from '../../drivers/network/create-netns-devices';
import { wireGuestNetwork } from '../../impd/wire-guest-network';
import { createTestBackground } from '../platform/create-test-background';
import { captureGuestFrames } from './capture-guest-frames';

// Runs inside `unshare -rnm` with a tmpfs /run, as the host lane's namespace scenario: builds a
// slot's namespace through the adapter, sends frames from a stand-in guest, releases the slot, and
// prints what it saw as JSON.
const STUB_GUEST = new URL('stub-guest.py', import.meta.url).pathname;

const db = await openMigratedCopy();

const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };

function findAddress(slot: number) {
  return deriveSlotAddress(slot, plan);
}

const network = wireGuestNetwork({
  db,
  taps: {
    setupTap: () => Promise.resolve(),
    removeTap: () => Promise.resolve(),
    readMac: () => null,
  },
  findAddress,
  isJailed: false,
  runAfterSlotFreed: () => Promise.resolve([]),
  background: createTestBackground(),
  mintLeaseId: () => 'lease-1',
  namespace: {
    devices: createNetnsDevices(runCommand),
    instance: 'lane',
    ports: { broker: 7000, resolver: 7053, hostTcp: [] },
  },
});

const address = findAddress(1);

// the inside link of every guest, which differs from the outside address, so a translation shows
// in what the host sees; the host has no IPv6
const link = { ...GUEST_LINK, ip6: null, gateway6: null };
const guestIp = '10.0.0.2';

const lease = await network.setupSlot({ slot: 1, impId: 'imp-a', link, state: 'open' });

const attachment = lease.attachment;

if (attachment.kind !== 'netns') {
  throw new Error('the lease is not a namespace lease');
}

const netns = attachment.netns;
const hostIf = attachment.hostIf;

async function runChecked(argv: readonly string[]): Promise<string> {
  const child = Bun.spawn([...argv], { stdout: 'pipe', stderr: 'pipe' });

  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  if (code !== 0) {
    throw new Error(`${argv.join(' ')} exited ${String(code)}: ${err}`);
  }

  return out.trim();
}

const AnswerSchema = z.object({ flags: z.number().nullable() });
const inNamespace = ['ip', 'netns', 'exec', netns, 'python3', '-I', STUB_GUEST];

function sendUdp(source: string, destination: string, port: number) {
  return captureGuestFrames(hostIf, () =>
    runChecked([
      ...inNamespace,
      'inject',
      'tap0',
      link.gatewayMac,
      link.mac,
      source,
      destination,
      String(port),
    ]),
  ).then((result) => result.seen);
}

async function connectTcp(destination: string, port: number) {
  const result = await captureGuestFrames(hostIf, () =>
    runChecked([
      ...inNamespace,
      'connect',
      'tap0',
      link.gatewayMac,
      link.mac,
      guestIp,
      destination,
      String(port),
    ]),
  );

  return {
    seen: result.seen.filter((frame) => frame.port === port),
    answer: AnswerSchema.parse(JSON.parse(result.acted)),
  };
}

// the namespace asks the guest's MAC for its address, which the stand-in does not answer
await runChecked([
  'ip',
  '-n',
  netns,
  'neigh',
  'replace',
  guestIp,
  'lladdr',
  link.mac,
  'dev',
  'tap0',
  'nud',
  'permanent',
]);

const broker = Bun.listen({
  hostname: '169.254.0.1',
  port: 7000,
  socket: { data: () => {}, open: () => {} },
});

const resolver = Bun.listen({
  hostname: '169.254.0.1',
  port: 7053,
  socket: { data: () => {}, open: () => {} },
});

const route = await runChecked(['ip', 'route', 'show', `${address.guestIp}/32`]);
const fromLinkAddress = await sendUdp(guestIp, '203.0.113.9', 5353);
const spoofed = await sendUdp('10.66.0.200', '203.0.113.9', 5353);
const spoofedAsOutside = await sendUdp(address.guestIp, '203.0.113.9', 5353);
const toBrokerPort = await connectTcp(link.gateway, 7000);
const toResolverPort = await connectTcp(link.gateway, 7053);
const toOtherGatewayPort = await connectTcp(link.gateway, 22);

broker.stop(true);
resolver.stop(true);

await network.releaseSlot(lease);

const namespaces = await runChecked(['ip', '-o', 'netns', 'list']);
const links = await runChecked(['ip', '-o', 'link', 'show']);
const routes = await runChecked(['ip', 'route', 'show']);

console.log(
  JSON.stringify({
    attachment,
    route,
    fromLinkAddress,
    spoofed,
    spoofedAsOutside,
    toBrokerPort,
    toResolverPort,
    toOtherGatewayPort,
    after: { namespaces, links: links.split('\n').map((line) => line.split(': ')[1]), routes },
  }),
);

await db.destroy();
