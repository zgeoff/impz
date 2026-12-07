import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { PEER_NONCE_LIMIT, writePeerNonce } from './write-peer-nonce';

async function setupTest() {
  const database = await createTestDatabase();

  const clock = { nowMs: 1_000_000 };

  return {
    clock,
    countNonces: async () => {
      const rows = await runSql(database.db, 'SELECT count(*) AS count FROM peer_nonces');

      return rows;
    },
    write: (issuer: string, nonce: string, createdAtMs: number) =>
      writePeerNonce(database.db, { issuer, nonce, createdAtMs }, () => clock.nowMs),
    fill: (issuer: string, count: number) =>
      runSql(
        database.db,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO peer_nonces (issuer, nonce, expires_at) SELECT ?, 'n' || i, ? FROM n`,
        [count, issuer, clock.nowMs + 10_000],
      ),
  };
}

test('#writePeerNonce writes the nonce of a fresh request, and refuses a copy of it', async () => {
  const ctx = await setupTest();
  const first = await ctx.write('host:a', 'n1', ctx.clock.nowMs);
  const copy = await ctx.write('host:a', 'n1', ctx.clock.nowMs);

  expect({ first, copy }).toStrictEqual({ first: 'written', copy: 'replayed' });
});

test('#writePeerNonce keeps one nonce apart for each issuer', async () => {
  const ctx = await setupTest();

  await ctx.write('host:a', 'n1', ctx.clock.nowMs);

  const other = await ctx.write('host:b', 'n1', ctx.clock.nowMs);

  expect(other).toBe('written');
});

test.each([
  { row: '60 s old', offsetMs: -60_000, expected: 'written' },
  { row: '61 s old', offsetMs: -61_000, expected: 'stale' },
  { row: '5 s ahead', offsetMs: 5000, expected: 'written' },
  { row: '6 s ahead', offsetMs: 6000, expected: 'ahead' },
])('#writePeerNonce answers $expected for a request $row', async (row) => {
  const ctx = await setupTest();
  const outcome = await ctx.write('host:a', 'n1', ctx.clock.nowMs + row.offsetMs);

  expect(outcome).toBe(row.expected);
});

test('#writePeerNonce writes no nonce for a request that is too old or too far ahead', async () => {
  const ctx = await setupTest();

  await ctx.write('host:a', 'old', ctx.clock.nowMs - 61_000);
  await ctx.write('host:a', 'ahead', ctx.clock.nowMs + 6000);

  const rows = await ctx.countNonces();

  expect(rows).toStrictEqual([{ count: 0 }]);
});

test('#writePeerNonce takes a nonce again once its 70 s are over', async () => {
  const ctx = await setupTest();

  await ctx.write('host:a', 'n1', ctx.clock.nowMs);

  ctx.clock.nowMs += 69_000;

  const early = await ctx.write('host:a', 'n1', ctx.clock.nowMs);

  ctx.clock.nowMs += 2000;

  const late = await ctx.write('host:a', 'n1', ctx.clock.nowMs);

  expect({ early, late }).toStrictEqual({ early: 'replayed', late: 'written' });
});

test('#writePeerNonce refuses an issuer at its limit of live nonces, and no other issuer', async () => {
  const ctx = await setupTest();

  await ctx.fill('host:a', PEER_NONCE_LIMIT);

  const full = await ctx.write('host:a', 'more', ctx.clock.nowMs);
  const other = await ctx.write('host:b', 'more', ctx.clock.nowMs);

  expect({ full, other }).toStrictEqual({ full: 'full', other: 'written' });
});

test('#writePeerNonce answers a repeat of a live nonce with replayed, for an issuer at its limit', async () => {
  const ctx = await setupTest();

  await ctx.fill('host:a', PEER_NONCE_LIMIT);

  const outcome = await ctx.write('host:a', 'n1', ctx.clock.nowMs);

  expect(outcome).toBe('replayed');
});

test('#writePeerNonce takes a nonce from an issuer whose live nonces have expired', async () => {
  const ctx = await setupTest();

  await ctx.fill('host:a', PEER_NONCE_LIMIT);

  ctx.clock.nowMs += 11_000;

  const outcome = await ctx.write('host:a', 'more', ctx.clock.nowMs);

  expect(outcome).toBe('written');
});
