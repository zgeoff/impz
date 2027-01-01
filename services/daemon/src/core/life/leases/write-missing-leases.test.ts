import { expect, test } from 'bun:test';
import { GUEST_LINK } from '../../../host-net/leases/guest-link';
import { parsePrefix64 } from '../../../host-net/net/derive-guest-ip6';
import { deriveSlotAddress, parseSubnet } from '../../../host-net/net/derive-slot-address';
import { createImp } from '../../../platform/db/list-imps';
import { listSlotLeases } from '../../../platform/db/list-slot-leases';
import { readGuestLink } from '../../../platform/db/read-guest-link';
import { writeGuestLink } from '../../../platform/db/write-guest-link';
import { createImage } from '../../../services/images/storage/create-image';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { writeMissingLeases } from './write-missing-leases';

// Imps that hold no lease: the state of every imp that an impd from before slot leases stored.
async function setupTest() {
  const database = await createTestDatabase();
  const image = await createImage(database.db, buildMockNewImage());

  let leaseCount = 0;

  await createImp(
    database.db,
    buildMockNewImp({
      id: 'imp-old-1',
      name: 'old-1',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 1,
      ip: '10.66.0.6',
    }),
  );

  await createImp(
    database.db,
    buildMockNewImp({
      id: 'imp-old-2',
      name: 'old-2',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 4,
      ip: '10.66.0.18',
    }),
  );

  const writeLeases = (
    prefix6: string | null,
    readTapMac: (tap: string) => string | null = () => null,
  ) =>
    writeMissingLeases({
      db: database.db,
      readTapMac,
      findAddress: (slot) =>
        deriveSlotAddress(slot, {
          subnet: parseSubnet('10.66.0.0/16'),
          portBase: 20_000,
          prefix6: prefix6 === null ? null : parsePrefix64(prefix6),
        }),
      mintLeaseId: () => {
        leaseCount += 1;

        return `lease-${String(leaseCount)}`;
      },
    });

  return { db: database.db, writeLeases };
}

test('it gives each imp without a lease an open host-tap lease with its link as it is today', async () => {
  const ctx = await setupTest();
  const written = await ctx.writeLeases(null);
  const leases = await listSlotLeases(ctx.db);

  expect([written, leases]).toStrictEqual([
    2,
    [
      {
        slot: 1,
        impId: 'imp-old-1',
        leaseId: 'lease-1',
        state: 'open',
        outsideIp: '10.66.0.6',
        outsideIp6: null,
        link: {
          ip: '10.66.0.6/30',
          gateway: '10.66.0.5',
          mac: '06:00:0a:42:00:06',
          gatewayMac: '06:01:0a:42:00:05',
          ip6: null,
          gateway6: null,
        },
        attachment: { kind: 'host-tap', tap: 'imp1' },
      },
      expect.objectContaining({ slot: 4, impId: 'imp-old-2', leaseId: 'lease-2' }),
    ],
  ]);
});

test('it stores the link of the imp in its row, with the IPv6 pair when the host has one', async () => {
  const ctx = await setupTest();

  await ctx.writeLeases('fd12:3456:789a::/64');

  const row = await ctx.db
    .selectFrom('imps')
    .select('guest_link')
    .where('id', '=', 'imp-old-1')
    .executeTakeFirstOrThrow();

  expect(JSON.parse(row.guest_link ?? 'null')).toStrictEqual({
    ip: '10.66.0.6/30',
    gateway: '10.66.0.5',
    mac: '06:00:0a:42:00:06',
    gatewayMac: '06:01:0a:42:00:05',
    ip6: 'fd12:3456:789a::a42:6/128',
    gateway6: 'fe80::1',
  });
});

test('it writes nothing for an imp that already holds a lease', async () => {
  const ctx = await setupTest();

  await ctx.writeLeases(null);

  const written = await ctx.writeLeases(null);
  const leases = await listSlotLeases(ctx.db);

  expect([written, leases.map((lease) => lease.leaseId)]).toStrictEqual([
    0,
    ['lease-1', 'lease-2'],
  ]);
});

test('it stores the MAC of a tap that exists as the gateway MAC, as its guest knows it', async () => {
  const ctx = await setupTest();

  await ctx.writeLeases(null, (tap) => (tap === 'imp1' ? '02:aa:bb:cc:dd:ee' : null));

  const leases = await listSlotLeases(ctx.db);

  expect(leases.map((lease) => lease.link.gatewayMac)).toStrictEqual([
    '02:aa:bb:cc:dd:ee',
    '06:01:0a:42:00:11',
  ]);
});

test('it keeps the stored link of a sleeping imp that holds no lease', async () => {
  const ctx = await setupTest();

  await writeGuestLink(ctx.db, 'imp-old-1', GUEST_LINK);

  const written = await ctx.writeLeases(null);
  const leases = await listSlotLeases(ctx.db);
  const stored = await readGuestLink(ctx.db, 'imp-old-1');

  expect([written, leases.map((lease) => lease.impId)]).toStrictEqual([1, ['imp-old-2']]);
  expect(stored).toStrictEqual(GUEST_LINK);
});
