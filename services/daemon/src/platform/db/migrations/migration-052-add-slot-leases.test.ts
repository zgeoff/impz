import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { sql } from 'kysely';
import { listSlotLeases } from '../../../core/life/leases/list-slot-leases';
import { writeSlotLease } from '../../../core/life/leases/write-slot-lease';
import { openHostDatabase } from '../../../impd/open-host-database';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const old = createUnmigratedDatabase();

  await runMigrationsTo(old, '051_add_imp_spent_memory');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(old);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('imp-old', 'old', 'img-old', 'sha256:aaaa', 'sleeping', 1, 256, 1, '10.66.0.6', 1, 1)
  `.execute(old);

  const bytes = old.sqlite.serialize();

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impd = await startTestImpd(stack, {
    openDatabase: (now) => openHostDatabase(Database.deserialize(bytes), now),
  });

  const readGuestLink = async () => {
    const imp = await impd.db
      .selectFrom('imps')
      .select('guest_link')
      .where('id', '=', 'imp-old')
      .executeTakeFirstOrThrow();

    const link: unknown = imp.guest_link === null ? null : JSON.parse(imp.guest_link);

    return link;
  };

  return { db: impd.db, readGuestLink };
}

test('it gives an imp stored before slot leases its host-tap lease and link when impd starts on the migrated database', async () => {
  const ctx = await setupTest();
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

  await expect(second).rejects.toThrow();
});
