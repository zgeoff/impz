import { existsSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import type { DeviceLease, ImpID, NetworkDriver } from '../../core/drivers/network/types';
import { createSlotLeases } from '../../core/life/leases/create-slot-leases';
import { createLinuxNetworkDriver } from '../../drivers/network/create-linux-network-driver';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import { deriveSlotAddress, parseSubnet } from '../../host-net/net/derive-slot-address';
import { createNetnsDevices } from '../../host-net/net/netns-devices';
import type { NetnsDevices } from '../../host-net/net/netns-devices';
import { createTapDevices } from '../../host-net/net/tap-devices';
import type { TapDevices } from '../../host-net/net/tap-devices';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestBackground } from '../platform/create-test-background';
import { removeImp } from '../platform/remove-imp';
import { captureGuestFrames } from './capture-guest-frames';

const root = z.string().parse(process.argv[2]);
const backend = z.enum(['stub', 'linux']).parse(process.argv[3]);
const moment = z.enum(['before', 'after']).parse(process.argv[4]);
const [originalNamespace, cut] = process.argv.slice(5);

const step = z
  .enum(['setUp', 'openLease', 'shutLease', 'removeDevice', 'restoreAll', 'tapUp', 'tapDown'])
  .optional()
  .parse(cut);

const link = { ...GUEST_LINK, ip6: null, gateway6: null };
const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };

function findAddress(slot: number) {
  return deriveSlotAddress(slot, plan);
}

const claim = { slot: 1, impId: 'cedar', link, state: 'claiming' as const };

const tapClaim = {
  slot: 2,
  impId: 'spruce',
  link: buildHostTapLink(findAddress(2)),
  state: 'open' as const,
};

const db = await openSharedDatabase(join(root, 'leases.sqlite'));

function buildStubDevices() {
  const path = join(root, 'namespace');
  const tap = join(root, 'tap');

  const writeRuleset: NetnsDevices['writeRuleset'] = async (request) => {
    const state = request.isOpen ? 'open' : 'shut';

    await Bun.write(path, state);
  };

  const devices: NetnsDevices = {
    setupNamespace: async (request) => {
      await Bun.write(
        join(root, 'owner'),
        JSON.stringify([request.owner?.uid, request.owner?.gid]),
      );

      await writeRuleset(request);
    },
    setupStandalone: () => Promise.reject(new Error('unexpected template')),
    removeNamespace: () => {
      rmSync(path, { force: true });

      return Promise.resolve();
    },
    probeNamespace: () => Promise.resolve(existsSync(path)),
    writeRuleset,
  };

  const taps: TapDevices = {
    setupTap: () => {
      writeFileSync(tap, 'up');

      return Promise.resolve();
    },
    removeTap: () => {
      rmSync(tap, { force: true });

      return Promise.resolve();
    },
    readMac: () => null,
  };

  return {
    devices,
    taps,
    readOwner: () => Bun.file(join(root, 'owner')).json(),
    probeTap: () => Promise.resolve(existsSync(tap)),
    probeNamespace: () => Promise.resolve(existsSync(path)),
    probeTraffic: () => Promise.resolve(readFileSync(path, 'utf8') === 'open'),
  };
}

function createLinuxDevices() {
  invariant(
    originalNamespace !== undefined &&
      originalNamespace !== '' &&
      originalNamespace !== readlinkSync('/proc/self/ns/net'),
  );

  return {
    devices: createNetnsDevices(runCommand),
    taps: createTapDevices(runCommand),
    readOwner: async () => {
      const result = await runCommand([
        'ip',
        'netns',
        'exec',
        'imp-lane-1',
        'cat',
        '/sys/class/net/tap0/owner',
        '/sys/class/net/tap0/group',
      ]);

      invariant(result.exitCode === 0, result.stderr);

      return result.stdout.trim().split('\n').map(Number);
    },
    probeTap: async () => {
      const result = await runCommand(['ip', 'link', 'show', 'imp2']);

      return result.exitCode === 0;
    },
    probeNamespace: () => Promise.resolve(existsSync('/run/netns/imp-lane-1')),
    probeTraffic: async () => {
      const result = await captureGuestFrames('imp1', async () => {
        const child = await runCommand([
          'ip',
          'netns',
          'exec',
          'imp-lane-1',
          'python3',
          '-I',
          join(import.meta.dir, 'stub-guest.py'),
          'inject',
          'tap0',
          link.gatewayMac,
          link.mac,
          '10.0.0.2',
          '203.0.113.9',
          '5353',
        ]);

        invariant(child.exitCode === 0, child.stderr);

        return child.stdout;
      });

      return result.seen.some((frame) => frame.protocol === 'udp' && frame.port === 5353);
    },
  };
}

const fixture = backend === 'linux' ? createLinuxDevices() : buildStubDevices();

async function runEffect(method: string, run: () => Promise<void>) {
  if (step === method && moment === 'before') {
    process.kill(process.pid, 'SIGKILL');
  }

  await run();

  if (step === method && moment === 'after') {
    process.kill(process.pid, 'SIGKILL');
  }
}

function createNetwork(kind: 'tap' | 'namespace') {
  const taps = fixture.taps;
  const setupMethod = kind === 'tap' ? 'tapUp' : 'setUp';
  const removeMethod = kind === 'tap' ? 'tapDown' : 'removeDevice';

  const namespace =
    kind === 'tap'
      ? null
      : {
          devices: fixture.devices,
          instance: 'lane',
          ports: { broker: 7000, resolver: 7053, hostTcp: [] },
        };

  const driver = createLinuxNetworkDriver({ taps, findAddress, namespace });

  const network = createSlotLeases({
    db,
    taps,
    findAddress,
    isJailed: true,
    runAfterSlotFreed: () => Promise.resolve([]),
    background: createTestBackground(),
    mintLeaseId: () => Bun.randomUUIDv7(),
    driver: {
      ...driver,
      setUp: (...args) => runEffect(setupMethod, () => driver.setUp(...args)),
      openLease: (lease) => runEffect('openLease', () => driver.openLease(lease)),
      shutLease: (lease) => runEffect('shutLease', () => driver.shutLease(lease)),
      removeDevice: (...args) => runEffect(removeMethod, () => driver.removeDevice(...args)),
      restoreAll: (leases) => runEffect('restoreAll', () => driver.restoreAll(leases)),
    },
  });

  return { ...network, driver };
}

async function runCut(action: NonNullable<typeof step>) {
  const child = Bun.spawn(
    [process.execPath, import.meta.path, root, backend, moment, originalNamespace ?? '', action],
    { stderr: 'inherit', stdout: 'inherit' },
  );

  await child.exited;

  invariant(child.signalCode === 'SIGKILL', `expected SIGKILL in ${action}`);
}

async function restore() {
  const network = createNetwork('namespace');

  await network.ensureSlots();

  return network;
}

async function runReplay() {
  const tap = createNetwork('tap');

  const refusal = await toSettledResult(tap.setupSlot({ ...tapClaim, state: 'claiming' }));

  invariant(
    refusal.status === 'rejected' &&
      refusal.reason instanceof Error &&
      refusal.reason.message.includes('cannot be claimed'),
  );

  const refused = await fixture.probeTap();

  await runCut('tapUp');

  const original = await tap.setupSlot(tapClaim);

  await tap.setupSlot(tapClaim);

  const up = await fixture.probeTap();

  const legacy = createNetwork('namespace');

  const closed = await toSettledResult(legacy.closeLease(original));

  invariant(closed.status === 'rejected');

  await runCut('tapDown');

  await tap.releaseSlot(original);
  await tap.releaseSlot(original);

  const down = await fixture.probeTap();

  const first = await createImp(
    db,
    buildMockNewImp({
      id: claim.impId,
      name: 'cedar',
      slot: claim.slot,
      ip: findAddress(claim.slot).guestIp,
    }),
  );

  await runCut('setUp');

  const setupCut = await fixture.probeNamespace();

  const setupTraffic = setupCut ? await fixture.probeTraffic() : null;

  const initial = await restore();
  const firstSetup = await fixture.probeTraffic();
  const owner: unknown = await fixture.readOwner();

  await initial.ensureSlots();

  const repeatSetup = await fixture.probeTraffic();
  const lease = await initial.setupSlot(claim);

  const impID = toTagged<ImpID>(lease.impId);
  const target = initial.driver.buildLease(lease.leaseId, impID, lease.slot);
  const rebuilt = initial.driver.buildLease(lease.leaseId, impID, lease.slot);

  invariant(first.jailUid !== null);

  const device: DeviceLease = {
    ...rebuilt,
    attachment: lease.attachment,
    guestLink: null,
    owner: { uid: first.jailUid, gid: first.jailUid },
    isRunning: false,
  };

  const fresh: NetworkDriver = createNetwork('namespace').driver;

  await fresh.restoreAll([{ lease: device, state: 'open' }]);

  const directOpen = await fixture.probeTraffic();

  const secondDriver: NetworkDriver = createNetwork('namespace').driver;

  await secondDriver.setUp(device, 'shut');

  const shut = await fixture.probeTraffic();

  await runCut('openLease');

  const opening = await fixture.probeTraffic();

  await runCut('restoreAll');

  const restoreCut = await fixture.probeTraffic();
  const restarted = await restore();
  const restoredOpen = await fixture.probeTraffic();

  await restarted.ensureSlots();

  const repeatedOpen = await fixture.probeTraffic();

  await restarted.openLease(lease);
  await restarted.openLease(lease);
  await fresh.openLease(device);

  const open = await fixture.probeTraffic();

  await runCut('shutLease');

  const shutting = await fixture.probeTraffic();
  const recovered = await restore();
  const restoredShut = await fixture.probeTraffic();

  await recovered.ensureSlots();

  const repeatedShut = await fixture.probeTraffic();

  await recovered.closeLease(lease);
  await recovered.closeLease(lease);

  await runCut('removeDevice');

  const retiring = await restore();
  const leaving = await fixture.probeNamespace();

  await retiring.releaseSlot(lease);
  await retiring.releaseSlot(lease);

  const gone = await fixture.probeNamespace();

  await removeImp(db, first.id);
  await createImp(db, buildMockNewImp({ id: 'elm', name: 'elm' }));

  const second = await createImp(
    db,
    buildMockNewImp({
      id: 'maple',
      name: 'maple',
      slot: claim.slot,
      ip: findAddress(claim.slot).guestIp,
    }),
  );

  const replacement = await retiring.setupSlot({ ...claim, impId: second.id, state: 'open' });

  await retiring.releaseSlot(lease);

  invariant(second.jailUid !== null);

  const current = {
    ...device,
    owner: { uid: second.jailUid, gid: second.jailUid },
    leaseID: replacement.leaseId,
    impID: toTagged<ImpID>(second.id),
    attachment: replacement.attachment,
  };

  await fresh.removeDevice(target, { lease: current, state: 'leaving' });

  const replacementOwner: unknown = await fixture.readOwner();
  const successor = await fixture.probeTraffic();

  await retiring.releaseSlot(replacement);

  return {
    address: rebuilt.address,
    gateway: rebuilt.gateway,
    owner,
    replacementOwner,
    setupCut,
    setupTraffic,
    firstSetup,
    repeatSetup,
    restoreCut,
    repeatedOpen,
    repeatedShut,
    directOpen,
    refused,
    up,
    down,
    shut,
    opening,
    restoredOpen,
    open,
    shutting,
    restoredShut,
    leaving,
    gone,
    successor,
  };
}

if (step === undefined) {
  const result = await runReplay();

  console.log(JSON.stringify(result));
} else {
  const kind = step === 'tapUp' || step === 'tapDown' ? 'tap' : 'namespace';
  const network = createNetwork(kind);
  const impID = kind === 'tap' ? tapClaim.impId : claim.impId;

  const lease = await network.readImpLease(impID);

  await match(step)
    .with('tapUp', () => network.setupSlot(tapClaim))
    .with('setUp', () => network.setupSlot(claim))
    .with('restoreAll', () => network.ensureSlots())
    .with('openLease', () => {
      invariant(lease);

      return network.openLease(lease);
    })
    .with('shutLease', () => {
      invariant(lease);

      return network.closeLease(lease);
    })
    .with('tapDown', 'removeDevice', () => {
      invariant(lease);

      return network.releaseSlot(lease);
    })
    .exhaustive();
}

await db.destroy();
