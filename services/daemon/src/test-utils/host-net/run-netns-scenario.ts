import { runCommand } from '@impz/process-bun';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import * as z from 'zod';
import { createNetnsGuestNetwork } from '../../host-net/leases/create-netns-guest-network';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import { deriveSlotAddress, parseSubnet } from '../../host-net/net/derive-slot-address';
import { createNetnsDevices } from '../../host-net/net/netns-devices';

// Runs inside `unshare -rnm` with a tmpfs /run, as the host lane's namespace scenario: builds a
// slot's namespace through the adapter, sends frames from a stand-in guest, releases the slot, and
// prints what it saw as JSON.
const STUB_GUEST = new URL('stub-guest.py', import.meta.url).pathname;

const db = await openMigratedCopy();

const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };

function findAddress(slot: number) {
  return deriveSlotAddress(slot, plan);
}

const network = createNetnsGuestNetwork({
  db,
  taps: {
    setupTap: () => Promise.resolve(),
    removeTap: () => Promise.resolve(),
    readMac: () => null,
  },
  findAddress,
  isJailed: false,
  startTimer: () => () => {},
  mintLeaseId: () => 'lease-1',
  devices: createNetnsDevices(runCommand),
  instance: 'lane',
  ports: { broker: 7000, resolver: 7053, hostTcp: [] },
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

const FrameSchema = z.object({
  source: z.string(),
  destination: z.string(),
  protocol: z.string(),
  port: z.number(),
});

type Frame = z.infer<typeof FrameSchema>;

const inNamespace = ['ip', 'netns', 'exec', netns, 'python3', '-I', STUB_GUEST];

// what the host end of the veth sees while the stand-in guest does something: the capture says
// when it listens, and stops when told
async function capture(act: () => Promise<string>): Promise<{ seen: Frame[]; acted: string }> {
  const child = Bun.spawn(['python3', '-I', STUB_GUEST, 'capture', hostIf], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  });

  const reader = child.stdout.getReader();

  const decoder = new TextDecoder();

  let output = '';

  while (!output.includes('ready\n')) {
    const chunk = await reader.read();

    if (chunk.done) {
      throw new Error('the capture ended before it listened');
    }

    output += decoder.decode(chunk.value);
  }

  const acted = await act();

  await child.stdin.write('stop\n');
  await child.stdin.end();

  while (true) {
    const chunk = await reader.read();

    if (chunk.done) {
      break;
    }

    output += decoder.decode(chunk.value);
  }

  await child.exited;

  return { seen: z.array(FrameSchema).parse(JSON.parse(output.replace('ready\n', ''))), acted };
}

function sendUdp(source: string, destination: string, port: number): Promise<Frame[]> {
  return capture(() =>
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
  const result = await capture(() =>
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
