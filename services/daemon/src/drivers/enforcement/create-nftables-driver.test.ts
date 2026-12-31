import { expect, mock, test } from 'bun:test';
import { buildMockForwarderPolicy } from '../../test-utils/network/build-mock-forwarder-policy';
import { buildStubNft } from '../../test-utils/network/build-stub-nft';
import { NftKilledError } from './create-nft-writer';
import type { NftRunner } from './create-nft-writer';
import { createNftablesDriver } from './create-nftables-driver';

function setupTest() {
  const nft = buildStubNft();
  const runNft = mock<NftRunner>(nft.runNft);
  const flushConnections = mock<(address: string) => Promise<void>>(() => Promise.resolve());
  const flushPair = mock<(first: string, second: string) => Promise<void>>(() => Promise.resolve());

  const driver = createNftablesDriver({
    runNft,
    flushConnections,
    flushPair,
    readForwardRules: () => Promise.resolve(''),
  });

  return { nft, runNft, flushConnections, flushPair, driver };
}

test('it replaces the whole table with the rules of a policy', async () => {
  const ctx = setupTest();

  const result = await ctx.driver.apply(
    buildMockForwarderPolicy({
      leases: [
        {
          leaseID: 'lease-a',
          slot: 0,
          address: '10.66.0.2',
          address6: null,
          mode: 'none',
          cidrs: [],
          testRegistry: null,
        },
      ],
    }),
  );

  expect({ result, table: ctx.nft.readTable() }).toStrictEqual({
    result: { kind: 'applied' },
    table: expect.stringContaining('chain slot0 {\n    ip saddr != 10.66.0.2 drop'),
  });
});

test('it answers with the reason when nft refuses a table', async () => {
  const ctx = setupTest();

  ctx.nft.refuse({ reason: 'Operation not permitted' });

  await expect(ctx.driver.apply(buildMockForwarderPolicy())).resolves.toStrictEqual({
    kind: 'refused',
    reason: 'nft exited 1: Operation not permitted',
  });
});

test('it answers that the outcome is unknown when nft is killed', async () => {
  const ctx = setupTest();

  ctx.runNft.mockRejectedValueOnce(new NftKilledError('nft exited 137: '));

  await expect(ctx.driver.apply(buildMockForwarderPolicy())).resolves.toStrictEqual({
    kind: 'unknown',
  });
});

test('it lets a grant into the sets of its lease in the script that takes the evicted addresses out', async () => {
  const ctx = setupTest();

  await ctx.driver.apply(
    buildMockForwarderPolicy({
      leases: [
        {
          leaseID: 'lease-a',
          slot: 3,
          address: '10.66.0.14',
          address6: null,
          mode: 'box',
          cidrs: [],
          testRegistry: null,
        },
      ],
    }),
  );

  const grant = { leaseID: 'lease-a', addresses: ['192.0.2.1', '2001:db8::1'] };

  const result = await ctx.driver.allow(grant, ['192.0.2.9']);

  expect({ result, scripts: ctx.nft.scripts.slice(1) }).toStrictEqual({
    result: { kind: 'applied' },
    scripts: [
      [
        'delete element inet imp_egress allow3 { 192.0.2.9 }\n',
        'add element inet imp_egress allow3 { 192.0.2.1 }\n',
        'add element inet imp_egress allow63 { 2001:db8::1 }\n',
      ].join(''),
    ],
  });
});

test('it takes withdrawn addresses out of the sets of their lease', async () => {
  const ctx = setupTest();

  await ctx.driver.apply(
    buildMockForwarderPolicy({
      leases: [
        {
          leaseID: 'lease-a',
          slot: 3,
          address: '10.66.0.14',
          address6: null,
          mode: 'box',
          cidrs: [],
          testRegistry: null,
        },
      ],
    }),
  );

  const result = await ctx.driver.withdraw({ leaseID: 'lease-a', addresses: ['192.0.2.1'] });

  expect({ result, scripts: ctx.nft.scripts.slice(1) }).toStrictEqual({
    result: { kind: 'applied' },
    scripts: ['delete element inet imp_egress allow3 { 192.0.2.1 }\n'],
  });
});

test('it refuses a grant asked for while a table that gives its slot to another lease waits', async () => {
  const ctx = setupTest();

  const rules = {
    slot: 3,
    address: '10.66.0.14',
    address6: null,
    mode: 'box',
    cidrs: [],
    testRegistry: null,
  } as const;

  await ctx.driver.apply(
    buildMockForwarderPolicy({ leases: [{ ...rules, leaseID: 'lease-old' }] }),
  );

  const held = ctx.nft.hold(() => true);

  const applied = ctx.driver.apply(
    buildMockForwarderPolicy({ leases: [{ ...rules, leaseID: 'lease-new' }] }),
  );

  await held.reached;

  const granted = ctx.driver.allow({ leaseID: 'lease-old', addresses: ['192.0.2.1'] });

  held.release();

  const results = await Promise.all([applied, granted]);

  expect({ results, runs: ctx.nft.runs.length }).toStrictEqual({
    results: [{ kind: 'applied' }, { kind: 'refused', reason: 'the lease is not in the table' }],
    runs: 2,
  });
});

test('it refuses every grant after a table that nft was killed over', async () => {
  const ctx = setupTest();

  const policy = buildMockForwarderPolicy({
    leases: [
      {
        leaseID: 'lease-a',
        slot: 3,
        address: '10.66.0.14',
        address6: null,
        mode: 'box',
        cidrs: [],
        testRegistry: null,
      },
    ],
  });

  await ctx.driver.apply(policy);

  ctx.nft.kill();

  await ctx.driver.apply(buildMockForwarderPolicy());

  await expect(
    ctx.driver.allow({ leaseID: 'lease-a', addresses: ['192.0.2.1'] }),
  ).resolves.toStrictEqual({ kind: 'refused', reason: 'the lease is not in the table' });
});

test('it refuses a grant to a lease whose slot has another lease in the table', async () => {
  const ctx = setupTest();

  const rules = {
    slot: 3,
    address: '10.66.0.14',
    address6: null,
    mode: 'box',
    cidrs: [],
    testRegistry: null,
  } as const;

  await ctx.driver.apply(
    buildMockForwarderPolicy({ leases: [{ ...rules, leaseID: 'lease-old' }] }),
  );

  await ctx.driver.apply(
    buildMockForwarderPolicy({ leases: [{ ...rules, leaseID: 'lease-new' }] }),
  );

  const result = await ctx.driver.allow({ leaseID: 'lease-old', addresses: ['192.0.2.1'] });

  expect({ result, runs: ctx.nft.runs.length }).toStrictEqual({
    result: { kind: 'refused', reason: 'the lease is not in the table' },
    runs: 2,
  });
});

test('it keeps the leases of the table in force when nft refuses a new one', async () => {
  const ctx = setupTest();

  await ctx.driver.apply(
    buildMockForwarderPolicy({
      leases: [
        {
          leaseID: 'lease-a',
          slot: 3,
          address: '10.66.0.14',
          address6: null,
          mode: 'box',
          cidrs: [],
          testRegistry: null,
        },
      ],
    }),
  );

  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  await ctx.driver.apply(buildMockForwarderPolicy());

  await expect(
    ctx.driver.allow({ leaseID: 'lease-a', addresses: ['192.0.2.1'] }),
  ).resolves.toStrictEqual({ kind: 'applied' });
});

test('it ends the connections of both addresses of a lease, though the first cannot be ended', async () => {
  const ctx = setupTest();

  ctx.flushConnections.mockRejectedValueOnce(new Error('conntrack is busy'));

  const result = await ctx.driver.flush({
    leaseID: 'lease-a',
    address: '10.66.0.2',
    address6: 'fd00::2',
  });

  expect({ result, flushed: ctx.flushConnections.mock.calls }).toStrictEqual({
    result: { kind: 'refused', reason: 'conntrack is busy' },
    flushed: [['10.66.0.2'], ['fd00::2']],
  });
});

test('it ends only the connections between two peers', async () => {
  const ctx = setupTest();

  const result = await ctx.driver.flush(
    { leaseID: 'lease-a', address: '10.66.0.2', address6: 'fd00::2' },
    { leaseID: 'lease-b', address: '10.66.0.6', address6: null },
  );

  expect({
    result,
    pairs: ctx.flushPair.mock.calls,
    whole: ctx.flushConnections.mock.calls,
  }).toStrictEqual({
    result: { kind: 'applied' },
    pairs: [['10.66.0.2', '10.66.0.6']],
    whole: [],
  });
});
