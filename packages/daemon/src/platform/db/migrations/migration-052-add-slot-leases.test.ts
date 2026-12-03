import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createHostTapGuestNetwork } from '../../../host-net/leases/create-host-tap-guest-network';
import { deriveSlotAddress, parseSubnet } from '../../../host-net/net/derive-slot-address';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { listSlotLeases } from '../list-slot-leases';
import { runMigrations, runMigrationsTo } from '../run-migrations';
import { writeSlotLease } from '../write-slot-lease';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '051_add_imp_spent_memory');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('imp-old', 'old', 'img-old', 'sha256:aaaa', 'sleeping', 1, 256, 1, '10.66.0.6', 1, 1)
  `.execute(db);

  await runMigrations(db);

  const readGuestLink = async () => {
    const imp = await db
      .selectFrom('imps')
      .select('guest_link')
      .where('id', '=', 'imp-old')
      .executeTakeFirstOrThrow();

    return imp.guest_link === null ? null : JSON.parse(imp.guest_link);
  };

  const network = createHostTapGuestNetwork({
    db,
    taps: {
      setupTap: () => Promise.resolve(),
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
    findAddress: (slot) =>
      deriveSlotAddress(slot, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 }),
    isJailed: false,
    startTimer: () => () => {},
    mintLeaseId: () => 'lease-old',
  });

  return { db, network, readGuestLink };
}

test('it keeps an imp stored before slot leases with no link and no lease, for impd to backfill at start', async () => {
  const ctx = await setupTest();
  const leases = await listSlotLeases(ctx.db);
  const link = await ctx.readGuestLink();

  expect([leases, link]).toStrictEqual([[], null]);
});

test('it gives an imp stored before slot leases its host-tap lease and link when impd backfills at start', async () => {
  const ctx = await setupTest();

  await ctx.network.writeMissingLeases();

  const leases = await listSlotLeases(ctx.db);
  const link = await ctx.readGuestLink();

  expect([leases.map((lease) => [lease.impId, lease.state, lease.attachment]), link]).toStrictEqual(
    [
      [['imp-old', 'open', { kind: 'host-tap', tap: 'imp1' }]],
      {
        ip: '10.66.0.6/30',
        gateway: '10.66.0.5',
        mac: '06:00:0a:42:00:06',
        gatewayMac: '06:01:0a:42:00:05',
        ip6: null,
        gateway6: null,
      },
    ],
  );
});

test.each([
  { name: 'a second lease on a slot', slot: 1, impId: 'imp-b' },
  { name: 'a second lease for an imp', slot: 2, impId: 'imp-a' },
])('it refuses $name', async (row) => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const lease = {
    slot: 1,
    impId: 'imp-a',
    leaseId: 'lease-1',
    state: 'open' as const,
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
    attachment: { kind: 'host-tap' as const, tap: 'imp1' },
  };

  await writeSlotLease(db, lease);

  const second = writeSlotLease(db, {
    ...lease,
    slot: row.slot,
    impId: row.impId,
    leaseId: 'lease-2',
  });

  expect(second).rejects.toThrow();
});
