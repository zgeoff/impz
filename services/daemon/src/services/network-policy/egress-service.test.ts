import { expect, mock, onTestFinished, test } from 'bun:test';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import * as dnsPacket from 'dns-packet';
import invariant from 'tiny-invariant';
import { parsePrefix64 } from '../../core/drivers/network/derive-guest-ip6';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import { readSlotLease } from '../../core/life/leases/read-slot-lease';
import { removeSlotLease } from '../../core/life/leases/remove-slot-lease';
import { writeSlotLease } from '../../core/life/leases/write-slot-lease';
import { readImpByName } from '../../core/rows/list-imps';
import { buildRefused } from '../../core/tables/refused';
import { resolveIpv6Plan } from '../../drivers/network/resolve-ipv6-plan';
import type { ImpdDeps } from '../../impd/impd-deps';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildStubNft } from '../../test-utils/drivers/build-stub-nft';
import { startStubBrokerGuestSocket } from '../../test-utils/features/start-stub-broker-guest-socket';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { buildMockDnsQuery } from '../../test-utils/services/build-mock-dns-query';
import { buildStubHostRoutes } from '../../test-utils/services/build-stub-host-routes';
import { seedGrant } from '../../test-utils/services/seed-grant';
import { startStubEchoServer } from '../../test-utils/services/start-stub-echo-server';
import type { EgressDeps } from './egress-service';

interface SetupOptions {
  readonly wrapDatabase?: NonNullable<Parameters<typeof startTestImpd>[1]>['wrapDatabase'];
  readonly nft?: Readonly<ReturnType<typeof buildStubNft>>;
  readonly egress?: Readonly<Partial<NonNullable<ImpdDeps['egress']>>>;
  readonly reach?: ImpdDeps['reach'];
  readonly broker?: Readonly<Partial<NonNullable<ImpdDeps['broker']>>>;
  readonly resolveIpv6?: ImpdDeps['resolveIpv6'];
  readonly testRegistry?: ImpdDeps['testRegistry'];
}

async function setupTest(options: Readonly<SetupOptions> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const nft = options.nft ?? buildStubNft();

  const resolved = await options.resolveIpv6?.();

  const ipv6 = resolved ?? undefined;

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
    ...(options.wrapDatabase !== undefined && { wrapDatabase: options.wrapDatabase }),
    runNft: nft.runNft,
    ...(ipv6 !== undefined && { ipv6 }),
    boundaries: {
      ...(options.broker !== undefined && { broker: options.broker }),
      ...(options.testRegistry !== undefined && { testRegistry: options.testRegistry }),
      taps: {
        setupTap: () => Promise.resolve(),
        removeTap: () => Promise.resolve(),
        readMac: () => null,
      },

      ...(options.egress !== undefined && { egress: options.egress }),
      reach: { ...buildStubHostRoutes().deps, ...options.reach },
    },
  });

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, { stack, nft });
}

test('it writes a new imp into the table, with its policy, before its guest starts', async () => {
  const ctx = await setupTest();

  const tables: (string | null)[] = [];

  ctx.fake.hooks.onUp = () => {
    tables.push(ctx.nft.readTable());

    return Promise.resolve();
  };

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  expect(tables).toHaveLength(1);

  expect(tables[0]?.replaceAll(`:${String(ctx.config.egressDnsPort)}`, ':<dns port>'))
    .toMatchInlineSnapshot(`
    "table inet imp_egress {}
    delete table inet imp_egress
    table inet imp_egress {
      set private {
        type ipv4_addr
        flags interval
        auto-merge
        elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4, 10.66.0.0/16 }
      }
      set blocked6 {
        type ipv6_addr
        flags interval
        auto-merge
        elements = { fc00::/7, fe80::/10, ff00::/8, ::/128, ::1/128, ::/96, ::ffff:0:0/96, ::ffff:0:0:0/96, 100::/64, 100:0:0:1::/64, 64:ff9b::/96, 64:ff9b:1::/48, 2002::/16, 2001::/32, 2001:2::/48, 2001:10::/28, 5f00::/16 }
      }
      set dns_taps {
        type ifname
        elements = { "imp0" }
      }
      set open_peer_taps {
        type ifname
      }
      set allow0 {
        type ipv4_addr
        size 4096
      }
      set cidr0 {
        type ipv4_addr
        flags interval
        auto-merge
      }
      set allow60 {
        type ipv6_addr
        size 4096
      }
      set cidr60 {
        type ipv6_addr
        flags interval
        auto-merge
      }
      chain deny {
        meta l4proto tcp reject with tcp reset
        reject with icmpx admin-prohibited
      }
      chain slot0 {
        ip saddr != 10.66.0.2 drop
        meta nfproto ipv6 drop
        ct state invalid drop
        ct state established,related accept
        ip daddr @cidr0 accept
        ip daddr @private goto deny
        ip daddr @allow0 accept
        ip6 daddr @cidr60 accept
        ip6 daddr @blocked6 goto deny
        ip6 daddr @allow60 accept
        goto deny
      }
      map slots {
        type ifname : verdict
        elements = { "imp0" : jump slot0 }
      }
      chain forward {
        type filter hook forward priority filter - 1; policy accept;
        iifname != "imp*" accept
        oifname "imp*" goto deny
        iifname vmap @slots
        goto deny
      }
      chain input {
        type filter hook input priority filter - 1; policy accept;
        iifname != "imp*" accept
        meta nfproto ipv4 accept
        icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } ip6 hoplimit 255 accept
        drop
      }
      chain dns {
        type nat hook prerouting priority dstnat - 1; policy accept;
        iifname @dns_taps meta nfproto ipv4 ip daddr != 10.66.0.0/16 meta l4proto { tcp, udp } th dport 53 redirect to :<dns port>
        iifname @open_peer_taps ip daddr { 1.1.1.1, 8.8.8.8 } meta l4proto { tcp, udp } th dport 53 redirect to :<dns port>
      }
    }
    "
  `);
});

test('it keeps the policy a new imp was created with', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await expect(ctx.client.imps.policy({ name: 'dev' })).resolves.toStrictEqual({
    mode: 'box',
    allow: ['github.com'],
  });
});

test('it takes a destroyed imp out of the table while its row still holds the slot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  const held = ctx.nft.hold((script) => script.startsWith('table') && !script.includes('slot0'));
  const destroyed = withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await held.reached;

  const row = await readImpByName(ctx.db, 'dev');

  held.release();

  await destroyed;

  expect(row?.name).toBe('dev');
});

test.each([
  ['the live disk with no egress', {}, { mode: 'none', allow: [] }],
  ['the live disk with an allow list', {}, { mode: 'box', allow: ['packages.example.test'] }],
  [
    'a checkpoint with an allow list',
    { checkpoint: 'before-update' },
    { mode: 'box', allow: ['packages.example.test'] },
  ],
] as const)(
  'it keeps the source policy and leaves its network behind when forking %s',
  async (_kind, from, sourcePolicy) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');
    await ctx.impd.imps.createImp({ name: 'kiln', policy: sourcePolicy });
    await ctx.client.networks.create({ name: 'ceramics' });
    await ctx.client.networks.join({ name: 'kiln', network: 'ceramics' });
    await ctx.client.checkpoints.create({ name: 'kiln', label: 'before-update' });

    const fork = await ctx.client.imps.fork({ source: 'kiln', name: 'kiln-copy', ...from });
    const policy = await ctx.client.imps.policy({ name: fork.name });
    const networks = await ctx.client.networks.list();

    expect({
      policy,
      members: networks.map((network) => [network.name, network.imps]),
    }).toStrictEqual({
      policy: sourcePolicy,
      members: [['ceramics', ['kiln']]],
    });
  },
);

test('it writes a fork into its first table with the policy of its source', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const first = ctx.nft.scripts.find((script) => script.includes('chain slot1'));

  expect(first).toInclude(
    '  chain slot1 {\n    ip saddr != 10.66.0.6 drop\n    meta nfproto ipv6 drop\n    goto deny\n  }\n',
  );
});

test.each([
  ['a box', 0, 'registry.npmjs.org', 'admit'],
  ['a box', 0, 'api.github.com', 'answer'],
  ['a box', 0, 'example.org', 'refuse'],
  ['an open imp', 1, 'registry.npmjs.org', 'answer'],
  ['a none imp', 2, 'api.github.com', 'answer'],
  ['a none imp', 2, 'registry.npmjs.org', 'refuse'],
  ['a public imp', 3, 'rebind.test', 'screen'],
  ['no imp', 9, 'registry.npmjs.org', null],
] as const)(
  'it gives %s in slot %p, asking for %p, the verdict %p',
  async (_label, slot, name, verdict) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imps = ctx.impd.imps;

    await imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['*.npmjs.org'] } });
    await imps.createImp({ name: 'web' });
    await imps.createImp({ name: 'shut', policy: { mode: 'none', allow: [] } });
    await imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });
    await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

    await seedGrant(ctx, 'dev', 'gh');
    await seedGrant(ctx, 'shut', 'gh');

    const given = await ctx.impd.egress.checkName(slot, name);

    expect(given).toBe(verdict);
  },
);

test("it admits a CNAME target of a box's allowed name as an alias", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['*.npmjs.org'] },
  });

  await ctx.impd.egress.writeAnswers(
    0,
    ['registry.npmjs.org', 'npm.cdn.test'],
    [{ address: '104.16.0.1', ttlS: 300 }],
  );

  const verdict = await ctx.impd.egress.checkName(0, 'npm.cdn.test');

  expect(verdict).toBe('admit');
});

test("it adds a box's admitted addresses to its sets, each family to its own", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  await ctx.impd.egress.writeAnswers(
    0,
    ['github.com'],
    [
      { address: '140.82.112.3', ttlS: 300 },
      { address: '2606:50c0:8000::153', ttlS: 300 },
    ],
  );

  expect(ctx.nft.scripts.at(-1)).toBe(
    'add element inet imp_egress allow0 { 140.82.112.3 }\nadd element inet imp_egress allow60 { 2606:50c0:8000::153 }\n',
  );
});

test('it writes nothing to nft for the answers of an imp that is not a box', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'web' });

  const before = ctx.nft.scripts.length;

  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 300 }]);

  expect(ctx.nft.scripts).toHaveLength(before);
});

test('it keeps admitted addresses in a rebuilt table', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 60 }]);
  await ctx.impd.imps.createImp({ name: 'web' });

  expect(ctx.nft.readTable()).toInclude(
    '  set allow0 {\n    type ipv4_addr\n    size 4096\n    elements = { 140.82.112.3 }\n  }\n',
  );
});

test('it sweeps nothing before an admitted address is due, whatever shorter TTL it came with', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 60 }]);

  const before = ctx.nft.scripts.length;

  ctx.advance(299_000);

  await ctx.impd.egress.runSweep();

  expect(ctx.nft.scripts).toHaveLength(before);
});

test('it sweeps an admitted address out of the set when it is due', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 60 }]);

  ctx.advance(300_000);

  await ctx.impd.egress.runSweep();

  expect(ctx.nft.scripts.at(-1)).toBe('delete element inet imp_egress allow0 { 140.82.112.3 }\n');
});

test('it writes the table without a due address when nft refused to take it out before', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 60 }]);

  ctx.advance(300_000);
  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  await expect(ctx.impd.egress.runSweep()).rejects.toThrow('table busy');

  const before = ctx.nft.scripts.length;

  await ctx.impd.egress.runSweep();

  const written = ctx.nft.scripts.slice(before);

  expect(written.map((script) => script.includes('140.82.112.3'))).toStrictEqual([false]);
});

test('it never sweeps an address that is not yet due, in another slot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.imps.createImp({ name: 'web', policy: { mode: 'box', allow: ['npmjs.org'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 60 }]);

  ctx.advance(200_000);

  await ctx.impd.egress.writeAnswers(1, ['npmjs.org'], [{ address: '104.16.0.1', ttlS: 60 }]);

  ctx.advance(100_000);

  const before = ctx.nft.scripts.length;

  await ctx.impd.egress.runSweep();

  expect(ctx.nft.scripts.slice(before)).toStrictEqual([
    'delete element inet imp_egress allow0 { 140.82.112.3 }\n',
  ]);

  expect(ctx.impd.egress.readAnswers(1)).toStrictEqual([
    { names: ['npmjs.org'], address: '104.16.0.1', ttlS: 200 },
  ]);
});

test('it runs the sweep every 30 seconds once started', async () => {
  const repeat = mock<NonNullable<EgressDeps['repeat']>>(() => () => {});

  await setupTest({ egress: { repeat } });

  expect(repeat).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 30_000);
});

test('it sweeps an address that is due out of the set on a run of the sweep', async () => {
  const runs: (() => void)[] = [];

  const ctx = await setupTest({
    egress: {
      repeat: (run) => {
        runs.push(run);

        return () => {};
      },
    },
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 60 }]);

  ctx.advance(300_000);

  const [sweep] = runs;

  invariant(sweep);
  sweep();

  await waitFor(() => {
    expect(ctx.nft.scripts.at(-1)).toBe('delete element inet imp_egress allow0 { 140.82.112.3 }\n');
  });
});

test('it logs a run of the sweep that nft refuses', async () => {
  const runs: (() => void)[] = [];

  const ctx = await setupTest({
    egress: {
      repeat: (run) => {
        runs.push(run);

        return () => {};
      },
    },
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 60 }]);

  ctx.advance(300_000);
  ctx.nft.refuse({ reason: 'table busy', match: (script) => script.startsWith('delete element') });

  const [sweep] = runs;

  invariant(sweep);
  sweep();

  await waitFor(() => {
    expect(ctx.logs).toContain('WARNING impd.egress sweep: nft exited 1: table busy');
  });
});

test('it stops the sweep when it stops', async () => {
  const stopSweep = mock();

  const ctx = await setupTest({
    egress: {
      repeat: () => () => {
        stopSweep();
      },
    },
  });

  ctx.impd.egress.stop();

  expect(stopSweep).toHaveBeenCalledOnce();
});

test('it lists what a box holds, with names and seconds left, for a warm move', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 600 }]);

  ctx.advance(100_000);

  expect(ctx.impd.egress.readAnswers(0)).toStrictEqual([
    { names: ['github.com'], address: '140.82.112.3', ttlS: 500 },
  ]);
});

test("it resolves a box's exact names when the box is created, and admits their addresses", async () => {
  const ctx = await setupTest({
    egress: { resolveExact: () => Promise.resolve([{ address: '140.82.112.3', ttlS: 60 }]) },
  });

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com', '*.npmjs.org'] },
  });

  await waitFor(() => {
    expect(ctx.nft.scripts.at(-1)).toBe('add element inet imp_egress allow0 { 140.82.112.3 }\n');
  });
});

test("it drops the answer of an old box's lookup that returns after a new box holds its slot", async () => {
  const lookup = Promise.withResolvers<{ address: string; ttlS: number }[]>();
  let lookups = 0;

  const ctx = await setupTest({
    egress: {
      resolveExact: () => {
        lookups += 1;

        return lookups === 1 ? lookup.promise : Promise.resolve([]);
      },
    },
  });

  await ctx.createTestImage('base');

  const old = await ctx.impd.imps.createImp({
    name: 'old',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await withNamedImp(ctx.db, 'old', ctx.imps.destroyImp);

  await waitFor(async () => {
    const leases = await listSlotLeases(ctx.db);

    expect(leases).toBeEmpty();
  });

  const replacement = await ctx.impd.imps.createImp({
    name: 'replacement',
    policy: { mode: 'box', allow: ['npmjs.org'] },
  });

  invariant(replacement.slot === old.slot, 'the new box takes the old slot');

  lookup.resolve([{ address: '140.82.112.3', ttlS: 60 }]);

  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  expect(ctx.nft.scripts.join('')).not.toContain('140.82.112.3');
});

test("it logs an exact name of a box's list that does not resolve", async () => {
  const ctx = await setupTest({
    egress: { resolveExact: () => Promise.reject(new Error('queryA ESERVFAIL github.com')) },
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  await waitFor(() => {
    expect(ctx.logs).toContain(
      'WARNING impd.egress imp=dev resolving github.com: queryA ESERVFAIL github.com',
    );
  });
});

test('it prunes the set of a tighter box to the names it still allows, and flushes the guest', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com', 'npmjs.org'] },
  });

  await ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 300 }]);
  await ctx.impd.egress.writeAnswers(0, ['npmjs.org'], [{ address: '104.16.0.1', ttlS: 300 }]);

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['npmjs.org'] },
  });

  expect(ctx.nft.readTable()).toInclude(
    '  set allow0 {\n    type ipv4_addr\n    size 4096\n    elements = { 104.16.0.1 }\n  }\n',
  );

  expect(ctx.flushed).toStrictEqual(['10.66.0.2']);
});

test('it keeps an address out of a tighter box when its lookup began under the old policy', async () => {
  const lookup = Promise.withResolvers<{ address: string; ttlS: number }[]>();

  const ctx = await setupTest({
    egress: {
      resolveExact: (name) => (name === 'github.com' ? lookup.promise : Promise.resolve([])),
    },
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['npmjs.org'] },
  });

  lookup.resolve([{ address: '140.82.112.3', ttlS: 60 }]);

  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  expect(ctx.nft.scripts.join('')).not.toContain('140.82.112.3');
});

test('it keeps only the names of the tighter box from the answers that land while it is written', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com', 'npmjs.org'] },
  });

  const table = ctx.nft.hold((script) => script.startsWith('table inet imp_egress {}\n'));

  const change = ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['npmjs.org'] },
  });

  await table.reached;

  const answers = [
    ctx.impd.egress.writeAnswers(0, ['github.com'], [{ address: '140.82.112.3', ttlS: 300 }]),
    ctx.impd.egress.writeAnswers(
      0,
      ['npmjs.org', 'npmjs.example.net'],
      [{ address: '104.16.0.1', ttlS: 300 }],
    ),
  ];

  table.release();

  await Promise.all([change, ...answers]);

  expect(ctx.nft.scripts.join('')).not.toContain('140.82.112.3');

  expect(ctx.impd.egress.readAnswers(0)).toStrictEqual([
    { names: ['npmjs.org', 'npmjs.example.net'], address: '104.16.0.1', ttlS: 300 },
  ]);

  await expect(ctx.impd.egress.checkName(0, 'npmjs.example.net')).resolves.toBe('admit');
});

test('it flushes the IPv6 flows of the guest too when its policy tightens', async () => {
  const prefix = parsePrefix64('fd12:3456:789a::/64');

  invariant(prefix);

  const ctx = await setupTest({
    resolveIpv6: () => Promise.resolve({ prefix, nat66: true, uplink: 'eth0' }),
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  expect(ctx.flushed).toStrictEqual(['10.66.0.2', 'fd12:3456:789a::a42:2']);
});

test('it answers with the policy and stillOpen when a flush fails, and the next pass ends them', async () => {
  const flushConnections = mock<(guestIp: string) => Promise<void>>(() => Promise.resolve());

  const ctx = await setupTest({ egress: { flushConnections } });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  flushConnections.mockRejectedValueOnce(new Error('conntrack exited 2'));

  const answer = await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await ctx.impd.egress.runSweep();
  await ctx.impd.egress.runSweep();

  expect(answer).toStrictEqual({
    policy: { mode: 'box', allow: ['github.com'] },
    stillOpen: 'conntrack exited 2',
  });

  // the call, and one pass
  expect(flushConnections.mock.calls).toStrictEqual([['10.66.0.2'], ['10.66.0.2']]);
});

test('it ends old connections after a kill between the table and the flush', async () => {
  const reached = Promise.withResolvers<void>();
  const flushConnections = mock<(guestIp: string) => Promise<void>>(() => Promise.resolve());

  flushConnections.mockImplementationOnce(() => {
    reached.resolve();

    return new Promise(() => {});
  });

  const ctx = await setupTest({ egress: { flushConnections } });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const change = ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  ignoreRejection(change, 'the kill leaves the call with no answer');

  await reached.promise;

  await ctx.restartImpd();

  expect(flushConnections.mock.calls).toStrictEqual([['10.66.0.2'], ['10.66.0.2']]);
});

test('it answers for a failed IPv4 flush only once the IPv6 flush has ended', async () => {
  const prefix = parsePrefix64('fd12:3456:789a::/64');

  invariant(prefix);

  const events: string[] = [];
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();

  const ctx = await setupTest({
    resolveIpv6: () => Promise.resolve({ prefix, nat66: true, uplink: 'eth0' }),
    egress: {
      flushConnections: async (guestIp) => {
        if (guestIp === '10.66.0.2') {
          throw new Error('conntrack exited 2');
        }

        started.resolve();

        await held.promise;

        events.push(`flushed ${guestIp}`);
      },
    },
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const change = ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  const answered = (async () => {
    const answer = await change;

    events.push(`still open: ${String(answer.stillOpen)}`);
  })();

  await started.promise;

  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  held.resolve();

  await answered;

  expect(events).toStrictEqual(['flushed fd12:3456:789a::a42:2', 'still open: conntrack exited 2']);
});

test('it flushes no flows and drops the sets when an imp opens up', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'open', allow: [] } });

  const table = ctx.nft.readTable();

  invariant(table !== null);

  expect(table).not.toInclude('allow0');
  expect(ctx.flushed).toStrictEqual([]);
});

test('it lets a public imp out only by the uplinks, and refuses it the private ranges, the host and IMP_EGRESS_DENY', async () => {
  updateEnv('IMP_EGRESS_DENY', '8.8.4.4,2a01:4f8::7/128');
  updateEnv('IMP_HOST_ADDRESSES', '2a01:4f8:1::5/64');

  const routes = buildStubHostRoutes({
    connected4: ['172.17.0.0/16', '172.17.0.2/32'],
    connected6: ['2001:db8:a::/64'],
    uplinks: { ipv4: ['eth0'], ipv6: ['eth0'] },
  });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });
  await ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'public', allow: [] } });

  const table = ctx.nft
    .readTable()
    ?.replaceAll(`:${String(ctx.config.egressDnsPort)}`, ':<dns port>');

  expect(ctx.flushed).toStrictEqual(['10.66.0.2']);

  expect(table).toMatchInlineSnapshot(`
    "table inet imp_egress {}
    delete table inet imp_egress
    table inet imp_egress {
      set private {
        type ipv4_addr
        flags interval
        auto-merge
        elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4, 10.66.0.0/16 }
      }
      set blocked6 {
        type ipv6_addr
        flags interval
        auto-merge
        elements = { fc00::/7, fe80::/10, ff00::/8, ::/128, ::1/128, ::/96, ::ffff:0:0/96, ::ffff:0:0:0/96, 100::/64, 100:0:0:1::/64, 64:ff9b::/96, 64:ff9b:1::/48, 2002::/16, 2001::/32, 2001:2::/48, 2001:10::/28, 5f00::/16 }
      }
      set public4 {
        type ipv4_addr
        flags interval
        auto-merge
        elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4, 10.66.0.0/16, 172.17.0.0/16, 172.17.0.2/32, 8.8.4.4/32 }
      }
      set public6 {
        type ipv6_addr
        flags interval
        auto-merge
        elements = { fc00::/7, fe80::/10, ff00::/8, ::/128, ::1/128, ::/96, ::ffff:0:0/96, ::ffff:0:0:0/96, 100::/64, 100:0:0:1::/64, 64:ff9b::/96, 64:ff9b:1::/48, 2002::/16, 2001::/32, 2001:2::/48, 2001:10::/28, 5f00::/16, 2001:db8::/32, 3fff::/20, 2001::/31, 2001:2::/32, 2001:4::/40, 2001:4:100::/44, 2001:4:110::/47, 2001:4:113::/48, 2001:4:114::/46, 2001:4:118::/45, 2001:4:120::/43, 2001:4:140::/42, 2001:4:180::/41, 2001:4:200::/39, 2001:4:400::/38, 2001:4:800::/37, 2001:4:1000::/36, 2001:4:2000::/35, 2001:4:4000::/34, 2001:4:8000::/33, 2001:5::/32, 2001:6::/31, 2001:8::/29, 2001:10::/28, 2001:40::/26, 2001:80::/25, 2001:100::/24, 2a01:4f8::7/128, 2a01:4f8:1::/64 }
      }
      set uplinks4 {
        type ifname
        elements = { "eth0" }
      }
      set uplinks6 {
        type ifname
        elements = { "eth0" }
      }
      set dns_taps {
        type ifname
        elements = { "imp0" }
      }
      set open_peer_taps {
        type ifname
      }
      chain deny {
        meta l4proto tcp reject with tcp reset
        reject with icmpx admin-prohibited
      }
      chain slot0 {
        ip saddr != 10.66.0.2 drop
        meta nfproto ipv6 drop
        ct state invalid drop
        meta nfproto ipv4 oifname != @uplinks4 goto deny
        meta nfproto ipv6 oifname != @uplinks6 goto deny
        ip daddr @public4 goto deny
        ip6 daddr @public6 goto deny
        accept
      }
      map slots {
        type ifname : verdict
        elements = { "imp0" : jump slot0 }
      }
      chain forward {
        type filter hook forward priority filter - 1; policy accept;
        iifname != "imp*" accept
        oifname "imp*" goto deny
        iifname vmap @slots
        goto deny
      }
      chain input {
        type filter hook input priority filter - 1; policy accept;
        iifname != "imp*" accept
        meta nfproto ipv4 accept
        icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } ip6 hoplimit 255 accept
        drop
      }
      chain dns {
        type nat hook prerouting priority dstnat - 1; policy accept;
        iifname @dns_taps meta nfproto ipv4 ip daddr != 10.66.0.0/16 meta l4proto { tcp, udp } th dport 53 redirect to :<dns port>
        iifname @open_peer_taps ip daddr { 1.1.1.1, 8.8.8.8 } meta l4proto { tcp, udp } th dport 53 redirect to :<dns port>
      }
    }
    "
  `);
});

test('it lets a builder, and no other public imp, reach the test registry on an e2e host', async () => {
  updateEnv('IMP_E2E', '1');
  updateEnv('IMP_BUILD_TEST_REGISTRY', 'registry.example.test:5443');
  updateEnv('IMP_BUILD_TEST_REGISTRY_CA', '/data/registry-ca.pem');

  const ctx = await setupTest({
    testRegistry: { readAddress: () => Promise.resolve('10.200.0.1') },
  });

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'imp-build-abcdefgh',
    policy: { mode: 'public', allow: [] },
    kind: 'builder',
  });

  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'public', allow: [] } });

  const table = ctx.nft.readTable() ?? '';

  expect(table).toInclude(
    [
      '  chain slot0 {',
      '    ip saddr != 10.66.0.2 drop',
      '    meta nfproto ipv6 drop',
      '    ct state invalid drop',
      '    meta nfproto ipv4 oifname != @uplinks4 goto deny',
      '    meta nfproto ipv6 oifname != @uplinks6 goto deny',
      '    ip daddr 10.200.0.1 tcp dport 5443 accept',
      '    ip daddr @public4 goto deny',
    ].join('\n'),
  );

  expect(table).toInclude(
    [
      '  chain slot1 {',
      '    ip saddr != 10.66.0.6 drop',
      '    meta nfproto ipv6 drop',
      '    ct state invalid drop',
      '    meta nfproto ipv4 oifname != @uplinks4 goto deny',
      '    meta nfproto ipv6 oifname != @uplinks6 goto deny',
      '    ip daddr @public4 goto deny',
    ].join('\n'),
  );

  expect(ctx.logs).toContain(
    'WARNING impd.image IMP_E2E=1 and IMP_BUILD_TEST_REGISTRY open 10.200.0.1:5443 to builders, for registry.example.test',
  );
});

test('it fails to start when the test registry name does not resolve', async () => {
  updateEnv('IMP_E2E', '1');
  updateEnv('IMP_BUILD_TEST_REGISTRY', 'registry.example.test:5443');
  updateEnv('IMP_BUILD_TEST_REGISTRY_CA', '/data/registry-ca.pem');

  const starting = setupTest({
    testRegistry: {
      readAddress: () => Promise.reject(new Error('getaddrinfo ENOTFOUND registry.example.test')),
    },
  });

  await expect(starting).rejects.toThrowWithMessage(
    Error,
    'getaddrinfo ENOTFOUND registry.example.test',
  );
});

test('it ends the plain tunnels of an imp that becomes public, but for those to an address that public allows', async () => {
  updateEnv('IMP_SUBNET', '127.0.0.0/16');

  const addresses = new Map([
    ['example.org', '93.184.215.14'],
    ['nas.test', '10.0.0.5'],
  ]);

  const dialTunnel = mock((_address: string, port: number) =>
    createConnection({ host: '127.0.0.1', port }),
  );

  const ctx = await setupTest({
    broker: {
      resolveTunnelTarget: (host, mode) =>
        mode === 'public' && host === '10.0.0.5'
          ? Promise.resolve(buildRefused('FORBIDDEN', 'a public imp may not reach 10.0.0.5'))
          : Promise.resolve(addresses.get(host) ?? host),
      dialTunnel,
    },
  });

  await ctx.createTestImage('base');

  const far = await startStubEchoServer(ctx.stack);

  await ctx.impd.imps.createImp({ name: 'dev' });

  const port = await ctx.impd.broker.listen(0);
  const allowed = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });
  const refused = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

  allowed.write(`CONNECT example.org:${String(far.port)} HTTP/1.1\r\n\r\n`);
  refused.write(`CONNECT nas.test:${String(far.port)} HTTP/1.1\r\n\r\n`);

  await waitFor(() => {
    expect(dialTunnel).toHaveBeenCalledTimes(2);
  });

  await ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'public', allow: [] } });

  // only the policy can have closed this one
  await refused.reply;

  allowed.write('still here');

  await waitFor(() => {
    expect(allowed.listReceived().at(-1)).toBe('still here');
  });
});

test('it ends a plain tunnel on the sweep when the table was applied after its call failed', async () => {
  updateEnv('IMP_SUBNET', '127.0.0.0/16');

  const dialTunnel = mock((_address: string, port: number) =>
    createConnection({ host: '127.0.0.1', port }),
  );

  const ctx = await setupTest({
    broker: { resolveTunnelTarget: () => Promise.resolve('93.184.215.14'), dialTunnel },
  });

  await ctx.createTestImage('base');

  const far = await startStubEchoServer(ctx.stack);
  const imp = await ctx.impd.imps.createImp({ name: 'dev' });
  const port = await ctx.impd.broker.listen(0);
  const guest = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

  guest.write(`CONNECT example.org:${String(far.port)} HTTP/1.1\r\n\r\n`);

  await waitFor(() => {
    expect(dialTunnel).toHaveBeenCalledOnce();
  });

  const held = ctx.nft.hold(() => true);

  onTestFinished(held.release);

  const change = ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await held.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  ctx.nft.refuse({ reason: 'table busy', times: 2 });
  held.release();

  await Promise.allSettled([change]);
  await ctx.impd.egress.refreshTable();

  // a later table that fails keeps the sweep trying, and keeps no tunnel open
  ctx.nft.refuse({ reason: 'table busy' });

  await Promise.allSettled([ctx.impd.egress.refreshTable()]);
  await ctx.impd.egress.runSweep();

  await expect(guest.reply).resolves.toStartWith('HTTP/1.1 200');
});

test('it keeps the plain tunnels of an imp that stays public', async () => {
  updateEnv('IMP_SUBNET', '127.0.0.0/16');

  const ctx = await setupTest({
    broker: {
      resolveTunnelTarget: () => Promise.resolve('93.184.215.14'),
      dialTunnel: (_address, port) => createConnection({ host: '127.0.0.1', port }),
    },
  });

  await ctx.createTestImage('base');

  const far = await startStubEchoServer(ctx.stack);

  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'public', allow: [] } });

  const brokerPort = await ctx.impd.broker.listen(0);

  const established = Promise.withResolvers<void>();
  const echoed = Promise.withResolvers<string>();

  const tunnel = createConnection(
    { host: '127.0.0.1', port: brokerPort, localAddress: '127.0.0.2' },
    () => {
      tunnel.write(
        `CONNECT example.org:${String(far.port)} HTTP/1.1\r\nHost: example.org:${String(far.port)}\r\n\r\n`,
      );
    },
  );

  ctx.stack.defer(() => {
    tunnel.destroy();
  });

  tunnel.on('error', () => {});

  tunnel.once('data', () => {
    established.resolve();

    tunnel.once('data', (chunk: Buffer) => {
      echoed.resolve(chunk.toString());
    });
  });

  await established.promise;

  await ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'public', allow: [] } });

  tunnel.write('still here');

  const echo = await echoed.promise;

  expect(echo).toBe('still here');
});

test('it refuses a public policy whose routes cannot be read, and leaves the imp as it was', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });
  await ctx.impd.imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });

  routes.failUplinks('ip -4 route show default exited 1');

  const change = ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'public', allow: [] },
  });

  await expect(change).rejects.toMatchObject({
    code: 'FIREWALL_REFUSED',
    message:
      'the old policy stays: impd cannot read the routes a public egress policy needs: ip -4 route show default exited 1',
  });

  await expect(ctx.client.imps.policy({ name: 'dev' })).resolves.toStrictEqual({
    mode: 'open',
    allow: [],
  });
});

test('it leaves a running public imp no uplink while the routes cannot be read', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });

  routes.failUplinks('ip -4 route show default exited 1');

  await ctx.impd.imps.createImp({ name: 'dev' });

  expect(ctx.nft.readTable()).toInclude('  set uplinks4 {\n    type ifname\n  }\n');

  expect(ctx.logs).toContain(
    "WARNING impd.egress imp=dev reading the host container's routes: ip -4 route show default exited 1",
  );
});

test('it refuses a public policy outright while the routes cannot be read', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });

  routes.failUplinks('ip -4 route show default exited 1');

  await ctx.impd.imps.createImp({ name: 'dev' });

  expect(ctx.impd.egress.checkPolicy({ mode: 'public', allow: [] })).toStrictEqual({
    kind: 'refused',
    code: 'POLICY_NOT_IN_FORCE',
    message:
      'impd cannot read the routes a public egress policy needs: ip -4 route show default exited 1',
  });
});

test('it accepts a public policy once the routes are back', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });

  routes.failUplinks('ip -4 route show default exited 1');

  await ctx.impd.imps.createImp({ name: 'dev' });

  const refusal = ctx.impd.egress.checkPolicy({ mode: 'public', allow: [] });

  routes.restoreUplinks();

  const answer = await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'public', allow: [] },
  });

  expect(refusal).toStrictEqual({
    kind: 'refused',
    code: 'POLICY_NOT_IN_FORCE',
    message:
      'impd cannot read the routes a public egress policy needs: ip -4 route show default exited 1',
  });

  expect(answer.policy).toStrictEqual({ mode: 'public', allow: [] });
  expect(ctx.impd.egress.checkPolicy({ mode: 'public', allow: [] })).toBeNull();
});

test('it builds the table again for a public imp once the routes are back', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });

  await withNamedImp(ctx.db, 'pub', ctx.imps.stopImp);

  routes.failUplinks('ip -4 route show default exited 1');

  await ctx.impd.imps.createImp({ name: 'dev' });

  routes.restoreUplinks();

  const pub = await readImpByName(ctx.db, 'pub');

  invariant(pub);

  await ctx.impd.egress.prepareSlot(pub.id);

  expect(ctx.nft.readTable()).toInclude(
    '  set uplinks4 {\n    type ifname\n    elements = { "eth0" }\n  }\n',
  );
});

test('it warns once that a public imp lacks the host addresses when IMP_HOST_ADDRESSES is empty', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const logs = captureImpdLogs();

  await ctx.impd.imps.createImp({ name: 'a', policy: { mode: 'public', allow: [] } });
  await ctx.impd.imps.createImp({ name: 'b', policy: { mode: 'public', allow: [] } });

  expect(logs.filter((line) => line.includes('IMP_HOST_ADDRESSES is empty'))).toStrictEqual([
    "WARNING impd.egress imp=a a public imp exists and IMP_HOST_ADDRESSES is empty, so only IMP_EGRESS_DENY keeps it from the Docker host's own addresses and networks; the systemd unit and the NixOS module fill it at each start, compose does not (docs/architecture/network/guest-networking.md#egress-and-dns)",
  ]);
});

test('it warns that a public imp lacks the host addresses even when IMP_EGRESS_DENY holds some', async () => {
  updateEnv('IMP_EGRESS_DENY', '203.0.113.7');

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'a', policy: { mode: 'public', allow: [] } });

  expect(ctx.logs.filter((line) => line.includes('IMP_HOST_ADDRESSES is empty'))).toHaveLength(1);
});

test('it gives no warning for a public imp when IMP_HOST_ADDRESSES is set', async () => {
  updateEnv('IMP_HOST_ADDRESSES', '203.0.113.9/24');

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'a', policy: { mode: 'public', allow: [] } });

  expect(ctx.logs.filter((line) => line.includes('IMP_HOST_ADDRESSES is empty'))).toBeEmpty();
});

test('it leaves the old policy in place, and flushes nothing, when nft refuses a change', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  ctx.nft.refuse({ reason: 'table busy', match: (script) => script.includes('allow0') });

  const change = ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await expect(change).rejects.toMatchObject({
    code: 'FIREWALL_REFUSED',
    message: 'the old policy stays: nft exited 1: table busy',
  });

  await expect(ctx.client.imps.policy({ name: 'dev' })).resolves.toStrictEqual({
    mode: 'open',
    allow: [],
  });

  expect(ctx.nft.readTable()).toInclude(
    '  chain slot0 {\n    ip saddr != 10.66.0.2 drop\n    meta nfproto ipv6 drop\n    ip daddr { 169.254.0.0/16, 100.64.0.0/10 } goto deny\n',
  );

  expect(ctx.flushed).toStrictEqual([]);
});

test('it keeps the addresses that a guest looked up when nft refuses a change', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['*.example.org'] },
  });

  await ctx.impd.egress.writeAnswers(
    0,
    ['www.example.org'],
    [{ address: '93.184.215.14', ttlS: 300 }],
  );

  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  const change = ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await expect(change).rejects.toMatchObject({ code: 'FIREWALL_REFUSED' });

  expect(ctx.impd.egress.readAnswers(0)).toStrictEqual([
    { names: ['www.example.org'], address: '93.184.215.14', ttlS: 300 },
  ]);

  expect(ctx.nft.readTable()).toInclude('93.184.215.14');
});

test('it ends no connection for a policy that was put back', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  const change = ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await Promise.allSettled([change]);
  await ctx.impd.egress.runSweep();

  await expect(change).rejects.toMatchObject({ code: 'FIREWALL_REFUSED' });

  expect(ctx.flushed).toStrictEqual([]);
});

test('it applies the stored policy when a claim ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const held = ctx.nft.hold(() => true);

  onTestFinished(held.release);

  const change = ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await held.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  ctx.nft.refuse({ reason: 'table busy', times: 2 });
  held.release();

  await expect(change).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: 'the new policy is stored, and tried again every 30 s: nft exited 1: table busy',
  });

  await updateImpMove(ctx.db, imp.id, null);

  await waitFor(() => {
    expect(ctx.flushed).toStrictEqual(['10.66.0.2']);
  });

  expect(ctx.nft.readTable()).toInclude('    meta nfproto ipv6 drop\n    goto deny\n');
});

test('it applies a table that failed at the start on the next pass of the timer', async () => {
  const passes: { run: () => void; durationMs: number }[] = [];

  const ctx = await setupTest({
    egress: {
      repeat: (run, durationMs) => {
        passes.push({ run, durationMs });

        return () => {};
      },
    },
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  ctx.nft.refuse({ reason: 'table busy' });

  const restarted = await ctx.restartImpd();

  ctx.nft.accept();

  const pass = passes.at(-1);

  invariant(pass);

  pass.run();

  await waitFor(() => {
    expect(restarted.egress.isEnforced()).toBeTrue();
  });

  const started = await withNamedImp(ctx.db, 'dev', restarted.imps.startImp);

  expect({ durationMs: pass.durationMs, state: requireAnswer(started).state }).toStrictEqual({
    durationMs: 30_000,
    state: 'running',
  });
});

test('it ends the connections it owes while the port of its resolver is taken', async () => {
  const flushConnections = mock<(guestIp: string) => Promise<void>>(() => Promise.resolve());

  const ctx = await setupTest({ egress: { flushConnections } });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  flushConnections.mockRejectedValueOnce(new Error('conntrack exited 2'));

  await ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  ctx.nft.refuse({ reason: 'table busy' });

  const restarted = await ctx.restartImpd();

  const taken = createSocket('udp4');

  onTestFinished(() => {
    taken.close();
  });

  taken.bind(ctx.config.egressDnsPort);

  await once(taken, 'listening');

  ctx.nft.accept();

  await expect(restarted.egress.runSweep()).rejects.toThrow('EADDRINUSE');

  // the call before the restart, and the pass
  expect(flushConnections.mock.calls).toStrictEqual([['10.66.0.2'], ['10.66.0.2']]);
});

test('it takes an open policy, and refuses a network, on a host whose nft fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  ctx.nft.refuse({ reason: 'table busy' });

  await ctx.restartImpd();

  const answer = await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'open', allow: [] },
  });

  await expect(ctx.client.networks.create({ name: 'lab' })).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message:
      'the change was put back, and the rules are tried again every 30 s: nft exited 1: table busy',
  });

  const networks = await ctx.client.networks.list();

  expect({ answer, networks }).toStrictEqual({
    answer: { policy: { mode: 'open', allow: [] }, stillOpen: null },
    networks: [],
  });
});

test('it changes a policy while the imp boots', async () => {
  const ctx = await setupTest();

  const reached = Promise.withResolvers<void>();
  const booted = Promise.withResolvers<void>();

  onTestFinished(() => {
    booted.resolve();
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  ctx.fake.hooks.onUp = async () => {
    reached.resolve();

    await booted.promise;
  };

  const starting = withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  await reached.promise;

  const answer = await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'none', allow: [] },
  });

  booted.resolve();

  const started = await starting;

  expect({ answer, state: started.state }).toStrictEqual({
    answer: { policy: { mode: 'none', allow: [] }, stillOpen: null },
    state: 'running',
  });
});

test('it starts an imp from the table in force, without writing it again', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  const before = ctx.nft.scripts.length;

  await withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  expect(ctx.nft.scripts).toHaveLength(before);
});

test('it writes the table again for an imp that starts on a new lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  const old = await readSlotLease(ctx.db, { impId: imp.id });

  invariant(old !== null);

  await removeSlotLease(ctx.db, old.leaseId);
  await writeSlotLease(ctx.db, { ...old, leaseId: 'lease-new' });

  const before = ctx.nft.scripts.length;

  await ctx.impd.egress.prepareSlot(imp.id);

  expect(ctx.nft.scripts.slice(before)).toStrictEqual([expect.stringContaining('chain slot0 {')]);
});

test('it writes the rules of an imp whose lease was missing at the start on the next sweep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  const lease = await readSlotLease(ctx.db, { impId: imp.id });

  invariant(lease !== null);

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);
  await removeSlotLease(ctx.db, lease.leaseId);

  await ctx.impd.egress.refreshTable();

  await writeSlotLease(ctx.db, lease);

  const before = ctx.nft.readTable();

  await ctx.impd.egress.runSweep();

  const tables = [before, ctx.nft.readTable()];

  expect(tables.map((table) => table?.includes('chain slot0 {'))).toStrictEqual([false, true]);
});

test('it refuses to start an imp while nobody knows which table is in force', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  const before = ctx.nft.scripts.length;

  // nft applies the open policy, and refuses to put the old one back
  ctx.nft.kill();
  ctx.nft.refuse({ reason: 'table busy', match: () => ctx.nft.scripts.length > before });

  await expect(
    ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'open', allow: [] } }),
  ).rejects.toMatchObject({ code: 'POLICY_NOT_IN_FORCE' });

  await expect(withNamedImp(ctx.db, 'dev', ctx.imps.startImp)).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
  });
});

test('it keeps the new policy, and says so, when a move claims the imp before the old one is back', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const held = ctx.nft.hold((script) => script.includes('allow0'));

  onTestFinished(held.release);

  const policy = { mode: 'box', allow: ['github.com'] } as const;
  const changed = ctx.client.imps.setPolicy({ name: 'dev', policy });

  await held.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  ctx.nft.refuse({ reason: 'table busy', times: 1 });
  held.release();

  await expect(changed).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: 'the new policy is stored, and a second try applied it: nft exited 1: table busy',
  });

  const stored = await ctx.impd.policies.readPolicy(imp.id);

  expect(stored).toStrictEqual(policy);
  expect(ctx.nft.readTable()).toInclude('set allow0 {');
});

test('it takes a policy change once nft takes scripts again after a refusal', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  ctx.nft.refuse({ reason: 'table busy', match: (script) => script.includes('allow0') });

  const refused = ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await Promise.allSettled([refused]);

  ctx.nft.accept();

  const answer = await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await expect(refused).rejects.toMatchObject({ code: 'FIREWALL_REFUSED' });

  expect(answer).toStrictEqual({
    policy: { mode: 'box', allow: ['github.com'] },
    stillOpen: null,
  });

  await expect(ctx.client.imps.policy({ name: 'dev' })).resolves.toStrictEqual({
    mode: 'box',
    allow: ['github.com'],
  });
});

test('it leaves nft and the database agreeing when a create meets a failing policy change', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  ctx.nft.refuse({ reason: 'table busy', match: (script) => script.includes('allow0') });

  const held = ctx.nft.hold((script) => script.includes('imp1'));
  const first = ctx.impd.imps.createImp({ name: 'first' });

  await held.reached;

  const second = ctx.impd.imps.createImp({ name: 'second' });

  await waitFor(async () => {
    const row = await readImpByName(ctx.db, 'second');

    expect(row).toBeDefined();
  });

  const change = ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  held.release();

  const results = await Promise.allSettled([change, first, second]);

  const table = ctx.nft.readTable();

  invariant(table !== null);

  expect(results.map((result) => result.status)).toStrictEqual([
    'rejected',
    'fulfilled',
    'fulfilled',
  ]);

  await expect(ctx.client.imps.policy({ name: 'dev' })).resolves.toStrictEqual({
    mode: 'open',
    allow: [],
  });

  expect(table).toInclude('chain slot2');
  expect(table).not.toInclude('allow0');
});

test('it refuses a box without nft', async () => {
  const nft = buildStubNft();

  nft.refuse({ reason: 'nft is not installed' });

  const ctx = await setupTest({ nft });

  await ctx.createTestImage('base');

  const create = ctx.client.imps.create({
    name: 'dev',
    policy: { mode: 'box', allow: [] },
  });

  await expect(create).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: 'impd cannot enforce a box egress policy here: nft exited 1: nft is not installed',
  });
});

test('it refuses to boot an imp whose policy is none without nft', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'shut', policy: { mode: 'none', allow: [] } });

  await withNamedImp(ctx.db, 'shut', ctx.imps.stopImp);

  ctx.nft.refuse({ reason: 'nft is not installed' });

  const restarted = await ctx.restartImpd();
  const answer = await withNamedImp(ctx.db, 'shut', restarted.imps.startImp);

  expect(answer).toMatchObject({
    kind: 'refused',
    code: 'POLICY_NOT_IN_FORCE',
    message: 'impd cannot enforce a none egress policy here: nft exited 1: nft is not installed',
  });
});

test('it runs an open imp without nft, and says the firewall is off', async () => {
  const nft = buildStubNft();

  nft.refuse({ reason: 'nft is not installed' });

  const ctx = await setupTest({ nft });

  await ctx.createTestImage('base');

  const web = await ctx.impd.imps.createImp({ name: 'web' });

  expect(web.state).toBe('running');
  expect(ctx.impd.egress.isEnforced()).toBeFalse();

  expect(ctx.logs).toContain(
    'ERROR impd.egress NO FIREWALL: nft exited 1: nft is not installed; imps with a public, box or none policy will not start (0 now)',
  );
});

test("it says nft is not installed when impd cannot start nft's binary", async () => {
  const ctx = await setupTest({
    egress: {
      runNft: () =>
        Promise.reject(
          Object.assign(new Error("ENOENT: no such file or directory, posix_spawn 'nft'"), {
            code: 'ENOENT',
          }),
        ),
    },
  });

  expect(ctx.impd.egress.checkPolicy({ mode: 'none', allow: [] })).toStrictEqual({
    kind: 'refused',
    code: 'POLICY_NOT_IN_FORCE',
    message: 'impd cannot enforce a none egress policy here: nft is not installed',
  });
});

test("it checks an IPv6 slot's source /128, and blocks the imps' /64 and the container's links", async () => {
  const prefix = parsePrefix64('fd12:3456:789a::/64');

  invariant(prefix);

  const routes = buildStubHostRoutes({ connected6: ['2001:db8:a::/64'] });

  const ctx = await setupTest({
    resolveIpv6: () => Promise.resolve({ prefix, nat66: true, uplink: 'eth0' }),
    reach: routes.deps,
  });

  await ctx.createTestImage('base');

  await ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: ['2001:db8:c::/48'] },
  });

  const table = ctx.nft
    .readTable()
    ?.replaceAll(`:${String(ctx.config.egressDnsPort)}`, ':<dns port>');

  expect(table).toMatchInlineSnapshot(`
    "table inet imp_egress {}
    delete table inet imp_egress
    table inet imp_egress {
      set private {
        type ipv4_addr
        flags interval
        auto-merge
        elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4, 10.66.0.0/16 }
      }
      set blocked6 {
        type ipv6_addr
        flags interval
        auto-merge
        elements = { fc00::/7, fe80::/10, ff00::/8, ::/128, ::1/128, ::/96, ::ffff:0:0/96, ::ffff:0:0:0/96, 100::/64, 100:0:0:1::/64, 64:ff9b::/96, 64:ff9b:1::/48, 2002::/16, 2001::/32, 2001:2::/48, 2001:10::/28, 5f00::/16, fd12:3456:789a::/64, 2001:db8:a::/64 }
      }
      set dns_taps {
        type ifname
        elements = { "imp0" }
      }
      set open_peer_taps {
        type ifname
      }
      set allow0 {
        type ipv4_addr
        size 4096
      }
      set cidr0 {
        type ipv4_addr
        flags interval
        auto-merge
      }
      set allow60 {
        type ipv6_addr
        size 4096
      }
      set cidr60 {
        type ipv6_addr
        flags interval
        auto-merge
        elements = { 2001:db8:c::/48 }
      }
      chain deny {
        meta l4proto tcp reject with tcp reset
        reject with icmpx admin-prohibited
      }
      chain slot0 {
        ip saddr != 10.66.0.2 drop
        ip6 saddr != fd12:3456:789a::a42:2 drop
        ct state invalid drop
        ct state established,related accept
        ip daddr @cidr0 accept
        ip daddr @private goto deny
        ip daddr @allow0 accept
        ip6 daddr @cidr60 accept
        ip6 daddr @blocked6 goto deny
        ip6 daddr @allow60 accept
        goto deny
      }
      map slots {
        type ifname : verdict
        elements = { "imp0" : jump slot0 }
      }
      chain forward {
        type filter hook forward priority filter - 1; policy accept;
        iifname != "imp*" accept
        oifname "imp*" goto deny
        iifname vmap @slots
        goto deny
      }
      chain input {
        type filter hook input priority filter - 1; policy accept;
        iifname != "imp*" accept
        meta nfproto ipv4 accept
        icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } ip6 hoplimit 255 accept
        drop
      }
      chain dns {
        type nat hook prerouting priority dstnat - 1; policy accept;
        iifname @dns_taps meta nfproto ipv4 ip daddr != 10.66.0.0/16 meta l4proto { tcp, udp } th dport 53 redirect to :<dns port>
        iifname @open_peer_taps ip daddr { 1.1.1.1, 8.8.8.8 } meta l4proto { tcp, udp } th dport 53 redirect to :<dns port>
      }
    }
    "
  `);
});

test('it turns IPv6 off when NAT66 fails, and still enforces the egress table', async () => {
  const nft = buildStubNft();

  nft.refuse({
    reason: 'Operation not supported',
    match: (script) => script.includes('masquerade'),
  });

  const prefix = parsePrefix64('fd12:3456:789a::/64');

  invariant(prefix);

  const ctx = await setupTest({
    nft,
    resolveIpv6: () =>
      resolveIpv6Plan(
        { kind: 'auto' },
        {
          readDefaultRoute: () => Promise.resolve('eth0'),
          readUlaPrefix: () => prefix,
          checkHostRules: () => Promise.resolve(null),
          runNft: nft.runNft,
        },
      ),
  });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  expect(ctx.impd.egress.isEnforced()).toBeTrue();

  expect(ctx.nft.readTable()).toInclude(
    '  chain slot0 {\n    ip saddr != 10.66.0.2 drop\n    meta nfproto ipv6 drop\n',
  );
});

test('it builds the table from the rows when nft refuses a network change and the undo throws', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.impd.imps.createImp({ name: 'web', networks: ['lab'] });
  await ctx.impd.imps.createImp({ name: 'db', networks: ['lab'] });

  const joined = ctx.nft.readTable();

  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  const undo = mock(() => Promise.reject(new Error('the database is gone')));

  const change = ctx.impd.egress.changeNetworks({
    write: async () => {
      await runSql(ctx.db, 'DELETE FROM networks');

      return null;
    },
    undo,
  });

  await expect(change).resolves.toStrictEqual({
    kind: 'refused',
    code: 'POLICY_NOT_IN_FORCE',
    message: 'the change stays (the database is gone): nft exited 1: table busy',
  });

  const table = ctx.nft.readTable();

  invariant(table !== null);

  expect(joined).toInclude('@net0');
  expect(table).not.toInclude('@net0');

  expect(ctx.logs).toContain(
    'WARNING impd.egress undoing a network change: the change stays (the database is gone)',
  );
});

test('it says why nft refused a network change, and keeps the network, when the undo succeeds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.impd.imps.createImp({ name: 'web', networks: ['lab'] });
  await ctx.impd.imps.createImp({ name: 'db', networks: ['lab'] });

  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  const change = ctx.client.networks.leave({ network: 'lab', name: 'db' });

  await expect(change).rejects.toMatchObject({
    code: 'FIREWALL_REFUSED',
    message: 'nothing changed: nft exited 1: table busy',
  });

  expect(ctx.nft.readTable()).toInclude(
    '  set net0 {\n    type ifname . ipv4_addr\n    elements = { "imp1" . 10.66.0.6, "imp0" . 10.66.0.2 }\n  }\n',
  );
});

test('it drops the flows of a pair that a change parts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.impd.imps.createImp({ name: 'web', networks: ['lab'] });
  await ctx.impd.imps.createImp({ name: 'db', networks: ['lab'] });
  await ctx.client.networks.remove({ name: 'lab' });

  expect(ctx.flushedPairs).toStrictEqual(['10.66.0.2 10.66.0.6']);
});

test('it keeps a network change whose parted pair stays connected, and ends the pair on the next pass', async () => {
  const flushPair = mock<(first: string, second: string) => Promise<void>>(() => Promise.resolve());

  flushPair.mockRejectedValueOnce(new Error('conntrack -D exited 1: Operation not permitted'));

  const ctx = await setupTest({ egress: { flushPair } });

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.impd.imps.createImp({ name: 'web', networks: ['lab'] });
  await ctx.impd.imps.createImp({ name: 'db', networks: ['lab'] });
  await ctx.client.networks.remove({ name: 'lab' });
  await ctx.impd.egress.runSweep();
  await ctx.impd.egress.runSweep();

  const networks = await ctx.client.networks.list();

  expect(networks).toStrictEqual([]);

  // the call, and one pass
  expect(flushPair.mock.calls).toStrictEqual([
    ['10.66.0.2', '10.66.0.6'],
    ['10.66.0.2', '10.66.0.6'],
  ]);

  expect(ctx.logs).toContainEqual(
    expect.stringMatching(
      /^WARNING impd.egress ending the connections of lease .*: conntrack -D exited 1: Operation not permitted$/u,
    ),
  );
});

test("it says once that setup-net.sh's imp-network ACCEPT is missing from a table with members", async () => {
  const ctx = await setupTest({
    egress: {
      readForwardRules: () =>
        Promise.resolve('-A FORWARD -m comment --comment imp-network -j ACCEPT\n'),
    },
  });

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  const logs = captureImpdLogs();

  await ctx.impd.imps.createImp({ name: 'web', networks: ['lab'] });
  await ctx.impd.imps.createImp({ name: 'db', networks: ['lab'] });

  expect(logs.filter((line) => line.includes('imp-network ACCEPT is missing'))).toStrictEqual([
    "WARNING impd.egress imp=web setup-net.sh's imp-network ACCEPT is missing from FORWARD; imps on a network cannot reach each other until the host container starts again",
  ]);
});

test('it logs a FORWARD chain it cannot read', async () => {
  const ctx = await setupTest({
    egress: {
      readForwardRules: () =>
        Promise.reject(new Error('iptables -S FORWARD exited 4: Permission denied')),
    },
  });

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.impd.imps.createImp({ name: 'web', networks: ['lab'] });

  expect(ctx.logs).toContain(
    'WARNING impd.egress imp=web reading FORWARD: iptables -S FORWARD exited 4: Permission denied',
  );
});

test('it rejects a policy read of an imp that does not exist as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.imps.policy({ name: 'ghost' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it rejects a policy change of an imp that does not exist as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.client.imps.setPolicy({ name: 'ghost', policy: { mode: 'none', allow: [] } }),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it rejects a policy change of an imp on the move as MOVING', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(
    ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } }),
  ).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('#setPolicy refuses when a move marks the imp after target lookup', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'open', allow: [] } });

  gate.arm();

  const changed = ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'none', allow: [] },
  });

  await gate.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  gate.release();

  await expect(changed).rejects.toMatchObject({ code: 'MOVING' });

  const policy = await ctx.impd.policies.readPolicy(imp.id);

  expect(policy).toStrictEqual({ mode: 'open', allow: [] });
});

test('it frees the DNS port when it stops', async () => {
  const ctx = await setupTest();

  ctx.impd.egress.stop();

  const socket = await Bun.udpSocket({ hostname: '0.0.0.0', port: ctx.config.egressDnsPort });

  onTestFinished(() => {
    socket.close();
  });

  const listener = Bun.listen({
    hostname: '0.0.0.0',
    port: ctx.config.egressDnsPort,
    socket: { data: () => {} },
  });

  onTestFinished(() => {
    listener.stop(true);
  });

  expect(socket.port).toBe(ctx.config.egressDnsPort);
  expect(listener.port).toBe(ctx.config.egressDnsPort);
});

test('#setPolicy reports that the restored policy is out of force when nft refuses both writes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  ctx.nft.refuse({ reason: 'table busy', times: 2 });

  const change = ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await expect(change).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: expect.stringContaining('the old policy is stored'),
  });

  const stored = await ctx.impd.policies.readPolicy(imp.id);

  expect(stored).toStrictEqual({ mode: 'open', allow: [] });
  expect(ctx.logs).toContain('WARNING impd.egress rebuilding the table: nft exited 1: table busy');
});

test('#setPolicy says that no policy is in force when no table was ever written on the host', async () => {
  const nft = buildStubNft();

  nft.refuse({ reason: 'nft is not installed' });

  const ctx = await setupTest({ nft });

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const change = ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await expect(change).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: expect.stringContaining('the old policy is stored'),
  });

  const stored = await ctx.impd.policies.readPolicy(imp.id);

  expect(stored).toStrictEqual({ mode: 'open', allow: [] });
});

test('#setPolicy refuses a caller whose token was removed, and keeps the policy it had', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  gate.arm();

  const setting = ctx
    .buildClient(token.secret)
    .imps.setPolicy({ name: 'dev', policy: { mode: 'open', allow: [] } });

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'agent' });

  gate.release();

  await expect(setting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const policy = await ctx.client.imps.policy({ name: 'dev' });

  expect(policy).toStrictEqual({ mode: 'box', allow: ['github.com'] });
});

test('#setPolicy refuses a caller whose live imp scope narrows after target lookup', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });
  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  gate.arm();

  const changed = ctx
    .buildClient(token.secret)
    .imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await gate.reached;

  await runSql(ctx.db, 'UPDATE tokens SET grants = ? WHERE name = ?', [
    JSON.stringify([{ on: { projects: ['elsewhere'] }, scope: 'manage' }]),
    'agent',
  ]);

  gate.release();

  await expect(changed).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const policy = await ctx.impd.policies.readPolicy(imp.id);

  expect(policy).toStrictEqual({ mode: 'open', allow: [] });
});

test('#setPolicy reads the caller in the transaction that writes the policy, before the write', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  const log = buildStatementLog(ctx.db);

  await ctx
    .buildClient(token.secret)
    .imps.setPolicy({ name: 'dev', policy: { mode: 'open', allow: [] } });

  const statements = log.readWriteTransaction('egress_policies');

  expect(
    statements.filter((statement) => /"tokens"|into "egress_policies"/u.test(statement)),
  ).toStrictEqual([
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
    expect.stringMatching(/^insert into "egress_policies"/u),
  ]);
});

test("it answers a moved imp's new network name, and not its old one, while the table write waits", async () => {
  updateEnv('IMP_SUBNET', '127.0.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.impd.imps.createImp({ name: 'web', networks: ['lab'] });
  await ctx.impd.imps.createImp({ name: 'db', networks: ['lab'] });

  const moved = await readImpByName(ctx.db, 'web');
  const peer = await readImpByName(ctx.db, 'db');

  invariant(moved && peer);

  const replies = new Map([
    [1, Promise.withResolvers<dnsPacket.Packet>()],
    [2, Promise.withResolvers<dnsPacket.Packet>()],
  ]);

  const socket = await Bun.udpSocket({
    hostname: peer.ip,
    socket: {
      data: (_socket, data) => {
        const reply = dnsPacket.decode(Buffer.from(data));

        replies.get(reply.id ?? 0)?.resolve(reply);
      },
    },
  });

  onTestFinished(() => {
    socket.close();
  });

  const held = ctx.nft.hold((script) => script.startsWith('table inet imp_egress {}\n'));

  onTestFinished(() => {
    held.release();
  });

  await ctx.client.imps.update({ name: 'web', project: 'shop' });

  await held.reached;

  socket.send(
    buildMockDnsQuery({ name: 'web.lab.internal', type: 'A', id: 1 }),
    ctx.config.egressDnsPort,
    '127.0.0.1',
  );

  socket.send(
    buildMockDnsQuery({ name: 'web--shop.lab.internal', type: 'A', id: 2 }),
    ctx.config.egressDnsPort,
    '127.0.0.1',
  );

  const received = await Promise.all([replies.get(1)?.promise, replies.get(2)?.promise]);

  expect(received).toMatchObject([
    { rcode: 'NXDOMAIN', answers: [] },
    {
      rcode: 'NOERROR',
      answers: [{ type: 'A', name: 'web--shop.lab.internal', data: moved.ip }],
    },
  ]);
});

test('it rebuilds the table, and with it the private network names, when an update moves an imp to another project', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const runsBefore = ctx.nft.runs.length;

  await ctx.client.imps.update({ name: 'dev', project: 'shop' });

  await waitFor(() => {
    expect(ctx.nft.runs.length).toBeGreaterThan(runsBefore);
  });
});
