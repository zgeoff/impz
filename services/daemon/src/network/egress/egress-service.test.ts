import { expect, mock, onTestFinished, test } from 'bun:test';
import { createConnection } from 'node:net';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';
import * as dnsPacket from 'dns-packet';
import invariant from 'tiny-invariant';
import { parsePrefix64 } from '../../host-net/net/derive-guest-ip6';
import { resolveIpv6Plan } from '../../host-net/net/ipv6-plan';
import type { ImpdDeps } from '../../impd/impd-deps';
import { readImpByName } from '../../platform/db/list-imps';
import {
  removeMember,
  removeNetwork,
  writeMember,
  writeNetwork,
} from '../../platform/db/list-networks';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { readEgressPolicy } from '../../platform/db/read-egress-policy';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { requireImpChange } from '../../services/access/principal/require-imp-change';
import { writeTokenRecord } from '../../services/access/storage/list-token-records';
import { buildStubHostRoutes } from '../../test-utils/host-net/build-stub-host-routes';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockDnsQuery } from '../../test-utils/network/build-mock-dns-query';
import { buildStubNft } from '../../test-utils/network/build-stub-nft';
import { startStubEchoServer } from '../../test-utils/network/start-stub-echo-server';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedGrant } from '../../test-utils/secrets/seed-grant';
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

  await expect(ctx.impd.egress.readPolicy({ kind: 'name', name: 'dev' })).resolves.toStrictEqual({
    mode: 'box',
    allow: ['github.com'],
  });
});

test('it takes a destroyed imp out of the table while its row still holds the slot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  const held = ctx.nft.hold((script) => script.startsWith('table') && !script.includes('slot0'));
  const destroyed = ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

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
    const policy = await ctx.impd.egress.readPolicy({ kind: 'name', name: fork.name });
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

  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'old' });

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

  await ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['npmjs.org'] },
  );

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

  await ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['npmjs.org'] },
  );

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

  const change = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['npmjs.org'] },
  );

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

  await ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['github.com'] },
  );

  expect(ctx.flushed).toStrictEqual(['10.66.0.2', 'fd12:3456:789a::a42:2']);
});

test('it rejects for a failed IPv4 flush only once the IPv6 flush has ended', async () => {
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

  const change = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['github.com'] },
  );

  const rejection = (async () => {
    try {
      await change;
    } catch (error) {
      events.push(String(error));
    }
  })();

  await started.promise;

  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  held.resolve();

  await rejection;

  expect(events).toStrictEqual(['flushed fd12:3456:789a::a42:2', 'Error: conntrack exited 2']);
});

test('it flushes no flows and drops the sets when an imp opens up', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });
  await ctx.impd.egress.setPolicy({ kind: 'name', name: 'dev' }, { mode: 'open', allow: [] });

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
  await ctx.impd.egress.setPolicy({ kind: 'name', name: 'dev' }, { mode: 'public', allow: [] });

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

test('it ends every plain tunnel of an imp that becomes public', async () => {
  updateEnv('IMP_SUBNET', '127.0.0.0/16');

  const ctx = await setupTest({
    broker: { resolveTunnelTarget: () => Promise.resolve('127.0.0.1') },
  });

  await ctx.createTestImage('base');

  const far = await startStubEchoServer(ctx.stack);

  await ctx.impd.imps.createImp({ name: 'dev' });

  const brokerPort = await ctx.impd.broker.listen(0);

  const established = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();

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
  });

  tunnel.once('close', () => {
    closed.resolve();
  });

  await established.promise;

  await ctx.impd.egress.setPolicy({ kind: 'name', name: 'dev' }, { mode: 'public', allow: [] });

  await closed.promise;

  expect(tunnel.destroyed).toBeTrue();
});

test('it keeps the plain tunnels of an imp that stays public', async () => {
  updateEnv('IMP_SUBNET', '127.0.0.0/16');

  const ctx = await setupTest({
    broker: { resolveTunnelTarget: () => Promise.resolve('127.0.0.1') },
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

  await ctx.impd.egress.setPolicy({ kind: 'name', name: 'dev' }, { mode: 'public', allow: [] });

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

  const change = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'public', allow: [] },
  );

  await expect(change).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message:
      'impd cannot read the routes a public egress policy needs: ip -4 route show default exited 1',
  });

  await expect(ctx.impd.egress.readPolicy({ kind: 'name', name: 'dev' })).resolves.toStrictEqual({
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

  expect(() => {
    ctx.impd.egress.requirePolicy({ mode: 'public', allow: [] });
  }).toThrowWithMessage(
    Error,
    'impd cannot read the routes a public egress policy needs: ip -4 route show default exited 1',
  );
});

test('it accepts a public policy once the routes are back', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });

  routes.failUplinks('ip -4 route show default exited 1');

  await ctx.impd.imps.createImp({ name: 'dev' });

  const refusal = Promise.try(() => {
    ctx.impd.egress.requirePolicy({ mode: 'public', allow: [] });
  });

  routes.restoreUplinks();

  const policy = await ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'public', allow: [] },
  );

  await expect(refusal).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  expect(policy).toStrictEqual({ mode: 'public', allow: [] });

  expect(() => {
    ctx.impd.egress.requirePolicy({ mode: 'public', allow: [] });
  }).not.toThrow();
});

test('it builds the table again for a public imp once the routes are back', async () => {
  const routes = buildStubHostRoutes({ uplinks: { ipv4: ['eth0'], ipv6: [] } });

  const ctx = await setupTest({ reach: routes.deps });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'pub', policy: { mode: 'public', allow: [] } });
  await ctx.impd.imps.stopImp({ kind: 'name', name: 'pub' });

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

  const change = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['github.com'] },
  );

  await expect(change).rejects.toThrow(new Error('nft exited 1: table busy'));

  await expect(ctx.impd.egress.readPolicy({ kind: 'name', name: 'dev' })).resolves.toStrictEqual({
    mode: 'open',
    allow: [],
  });

  expect(ctx.nft.readTable()).toInclude(
    '  chain slot0 {\n    ip saddr != 10.66.0.2 drop\n    meta nfproto ipv6 drop\n    ip daddr { 169.254.0.0/16, 100.64.0.0/10 } goto deny\n',
  );

  expect(ctx.flushed).toStrictEqual([]);
});

test('#setPolicy keeps the committed policy when a move marks the imp before nft fails', async () => {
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
    message: expect.stringContaining('the new policy is stored'),
  });

  const stored = await readEgressPolicy(ctx.db, imp.id);

  expect(stored).toStrictEqual(policy);
});

test('it takes a policy change once nft takes scripts again after a refusal', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev' });

  ctx.nft.refuse({ reason: 'table busy', match: (script) => script.includes('allow0') });

  const refused = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['github.com'] },
  );

  await Promise.allSettled([refused]);

  ctx.nft.accept();

  const policy = await ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['github.com'] },
  );

  await expect(refused).rejects.toThrow(new Error('nft exited 1: table busy'));

  expect(policy).toStrictEqual({ mode: 'box', allow: ['github.com'] });

  await expect(ctx.impd.egress.readPolicy({ kind: 'name', name: 'dev' })).resolves.toStrictEqual({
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

  const change = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['github.com'] },
  );

  held.release();

  const results = await Promise.allSettled([change, first, second]);

  const table = ctx.nft.readTable();

  invariant(table !== null);

  expect(results.map((result) => result.status)).toStrictEqual([
    'rejected',
    'fulfilled',
    'fulfilled',
  ]);

  await expect(ctx.impd.egress.readPolicy({ kind: 'name', name: 'dev' })).resolves.toStrictEqual({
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

  const create = ctx.impd.imps.createImp({
    name: 'dev',
    policy: { mode: 'box', allow: [] },
  });

  await expect(create).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'impd cannot enforce a box egress policy here: nft exited 1: nft is not installed',
  });
});

test('it refuses to boot an imp whose policy is none without nft', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'shut', policy: { mode: 'none', allow: [] } });
  await ctx.impd.imps.stopImp({ kind: 'name', name: 'shut' });

  ctx.nft.refuse({ reason: 'nft is not installed' });

  const restarted = await ctx.restartImpd();

  await expect(restarted.imps.startImp({ kind: 'name', name: 'shut' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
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

  expect(() => {
    ctx.impd.egress.requirePolicy({ mode: 'none', allow: [] });
  }).toThrowWithMessage(
    Error,
    'impd cannot enforce a none egress policy here: nft is not installed',
  );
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

  const network = await writeNetwork(ctx.db, 'lab');

  invariant(network);

  await ctx.impd.imps.createImp({ name: 'web', networkIds: [network.id] });
  await ctx.impd.imps.createImp({ name: 'db', networkIds: [network.id] });

  const joined = ctx.nft.readTable();

  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  const undo = mock(() => Promise.reject(new Error('the database is gone')));

  const change = ctx.impd.egress.changeNetworks({
    write: () => removeNetwork(ctx.db, network.id),
    undo,
  });

  await expect(change).rejects.toThrow(
    new Error(
      'nft exited 1: table busy; the network change could not be undone and may have applied',
    ),
  );

  const table = ctx.nft.readTable();

  invariant(table !== null);

  expect(joined).toInclude('@net0');
  expect(table).not.toInclude('@net0');
  expect(undo).toHaveBeenCalledTimes(2);

  expect(ctx.logs.filter((line) => line.includes('undoing a network change'))).toStrictEqual([
    'WARNING impd.egress undoing a network change (try 1): the database is gone',
    'WARNING impd.egress undoing a network change (try 2): the database is gone',
  ]);
});

test('it rethrows the refusal of nft, and keeps the network, when the undo of a change succeeds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const network = await writeNetwork(ctx.db, 'lab');

  invariant(network);

  await ctx.impd.imps.createImp({ name: 'web', networkIds: [network.id] });
  await ctx.impd.imps.createImp({ name: 'db', networkIds: [network.id] });

  const dbImp = await readImpByName(ctx.db, 'db');

  invariant(dbImp);

  ctx.nft.refuse({ reason: 'table busy', times: 1 });

  const change = ctx.impd.egress.changeNetworks({
    write: () => removeMember(ctx.db, network.id, dbImp.id),
    undo: async () => {
      await writeMember(ctx.db, network.id, dbImp.id);
    },
  });

  await expect(change).rejects.toThrow(new Error('nft exited 1: table busy'));

  expect(ctx.nft.readTable()).toInclude(
    '  set net0 {\n    type ifname . ipv4_addr\n    elements = { "imp1" . 10.66.0.6, "imp0" . 10.66.0.2 }\n  }\n',
  );
});

test('it drops the flows of a pair that a change parts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const network = await writeNetwork(ctx.db, 'lab');

  invariant(network);

  await ctx.impd.imps.createImp({ name: 'web', networkIds: [network.id] });
  await ctx.impd.imps.createImp({ name: 'db', networkIds: [network.id] });

  await ctx.impd.egress.changeNetworks({
    write: () => removeNetwork(ctx.db, network.id),
    undo: () => Promise.resolve(),
  });

  expect(ctx.flushedPairs).toStrictEqual(['10.66.0.2 10.66.0.6']);
});

test('it logs a pair whose flows cannot be dropped, and keeps the change', async () => {
  const ctx = await setupTest({
    egress: {
      flushPair: () => Promise.reject(new Error('conntrack -D exited 1: Operation not permitted')),
    },
  });

  await ctx.createTestImage('base');

  const network = await writeNetwork(ctx.db, 'lab');

  invariant(network);

  await ctx.impd.imps.createImp({ name: 'web', networkIds: [network.id] });
  await ctx.impd.imps.createImp({ name: 'db', networkIds: [network.id] });

  const result = await ctx.impd.egress.changeNetworks({
    write: () => removeNetwork(ctx.db, network.id).then(() => 'removed'),
    undo: () => Promise.resolve(),
  });

  expect(result).toBe('removed');

  expect(ctx.logs).toContain(
    'WARNING impd.egress 10.66.0.2 10.66.0.6: conntrack -D exited 1: Operation not permitted',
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

  const network = await writeNetwork(ctx.db, 'lab');

  invariant(network);

  const logs = captureImpdLogs();

  await ctx.impd.imps.createImp({ name: 'web', networkIds: [network.id] });
  await ctx.impd.imps.createImp({ name: 'db', networkIds: [network.id] });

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

  const network = await writeNetwork(ctx.db, 'lab');

  invariant(network);

  await ctx.impd.imps.createImp({ name: 'web', networkIds: [network.id] });

  expect(ctx.logs).toContain(
    'WARNING impd.egress imp=web reading FORWARD: iptables -S FORWARD exited 4: Permission denied',
  );
});

test('it rejects a policy read of an imp that does not exist as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await expect(ctx.impd.egress.readPolicy({ kind: 'name', name: 'ghost' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it rejects a policy change of an imp that does not exist as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.impd.egress.setPolicy({ kind: 'name', name: 'ghost' }, { mode: 'none', allow: [] }),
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
    ctx.impd.egress.setPolicy({ kind: 'name', name: 'dev' }, { mode: 'none', allow: [] }),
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

  const changed = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'none', allow: [] },
  );

  await gate.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  gate.release();

  await expect(changed).rejects.toMatchObject({ code: 'MOVING' });

  const policy = await readEgressPolicy(ctx.db, imp.id);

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

  const stored = await readEgressPolicy(ctx.db, imp.id);

  expect(stored).toStrictEqual({ mode: 'open', allow: [] });
  expect(ctx.logs).toContain('WARNING impd.egress rebuilding the table: nft exited 1: table busy');
});

test('#setPolicy refuses a caller whose token was removed, and keeps the policy it had', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const setting = ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev', caller },
    { mode: 'open', allow: [] },
  );

  await expect(setting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev !== undefined);

  const policy = await readEgressPolicy(ctx.db, dev.id);

  expect(policy).toStrictEqual({ mode: 'box', allow: ['github.com'] });
});

test('#setPolicy refuses a caller whose live imp scope narrows after target lookup', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });

  gate.arm();

  const changed = ctx.impd.egress.setPolicy(
    {
      kind: 'name',
      name: 'dev',
      caller,
      checkHeld: (live, current) => {
        requireImpChange(live, {
          current: toImpAttributes(current),
          becomes: null,
          reference: 'dev',
          scope: 'manage',
        });
      },
    },
    { mode: 'none', allow: [] },
  );

  await gate.reached;

  await runSql(ctx.db, 'UPDATE tokens SET grants = ? WHERE id = ?', [
    JSON.stringify([{ on: { projects: ['elsewhere'] }, scope: 'manage' }]),
    token.id,
  ]);

  gate.release();

  await expect(changed).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const policy = await readEgressPolicy(ctx.db, imp.id);

  expect(policy).toStrictEqual({ mode: 'open', allow: [] });
});

test('#setPolicy reads the caller first in the transaction that writes the policy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', policy: { mode: 'box', allow: ['github.com'] } });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await ctx.impd.egress.setPolicy(
    { kind: 'name', name: 'dev', caller },
    { mode: 'open', allow: [] },
  );

  expect(log.readWriteTransaction('imps').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test("it answers a moved imp's new network name, and not its old one, while the table write waits", async () => {
  updateEnv('IMP_SUBNET', '127.0.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const network = await writeNetwork(ctx.db, 'lab');

  invariant(network);

  await ctx.impd.imps.createImp({ name: 'web', networkIds: [network.id] });
  await ctx.impd.imps.createImp({ name: 'db', networkIds: [network.id] });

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
