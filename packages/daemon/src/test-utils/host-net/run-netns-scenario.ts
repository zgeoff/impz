import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { createNetnsGuestNetwork } from '../../host-net/leases/create-netns-guest-network';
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
  devices: createNetnsDevices(),
  instance: 'lane',
  ports: { broker: 7000, resolver: 7053 },
});

const address = findAddress(1);
const link = { ...buildHostTapLink(address), ip6: null, gateway6: null };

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

interface Frame {
  readonly source: string;
  readonly destination: string;
  readonly port: number;
}

// what the host end of the veth sees while the stand-in guest sends one frame
async function send(source: string, destination: string, port: number): Promise<Frame[]> {
  const capturing = runChecked(['python3', '-I', STUB_GUEST, 'capture', hostIf, '0.6']);

  await Bun.sleep(150);

  await runChecked([
    'ip',
    'netns',
    'exec',
    netns,
    'python3',
    '-I',
    STUB_GUEST,
    'inject',
    'tap0',
    link.gatewayMac,
    link.mac,
    source,
    destination,
    String(port),
  ]);

  const captured = await capturing;

  return JSON.parse(captured);
}

const route = await runChecked(['ip', 'route', 'show', `${address.guestIp}/32`]);
const fromLinkAddress = await send(address.guestIp, '203.0.113.9', 5353);
const spoofed = await send('10.66.0.200', '203.0.113.9', 5353);
const toBrokerPort = await send(address.guestIp, address.hostIp, 7000);
const toOtherGatewayPort = await send(address.guestIp, address.hostIp, 22);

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
    toBrokerPort,
    toOtherGatewayPort,
    after: { namespaces, links: links.split('\n').map((line) => line.split(': ')[1]), routes },
  }),
);

await db.destroy();
