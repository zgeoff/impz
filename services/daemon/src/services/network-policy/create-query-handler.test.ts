import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import * as dnsPacket from 'dns-packet';
import { buildImpdLog } from '../../impd/build-impd-log';
import { startRealTimer } from '../../platform/process/start-real-timer';
import { createStubGuestNetwork } from '../../test-utils/core/create-stub-guest-network';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildMockDnsQuery } from '../../test-utils/services/build-mock-dns-query';
import { buildMockDnsReply } from '../../test-utils/services/build-mock-dns-reply';
import { buildMockNetworkMember } from '../../test-utils/services/build-mock-network-member';
import { createStubEgressService } from '../../test-utils/services/create-stub-egress-service';
import { startStubDnsUpstream } from '../../test-utils/services/start-stub-dns-upstream';
import { createDnsForward } from './create-dns-forward';
import {
  DEFAULT_TCP_LIMITS,
  createQueryHandler,
  createSocketErrorReport,
  startResolverServer,
} from './create-query-handler';
import type { QueryHandler } from './create-query-handler';

test('#createQueryHandler admits the CNAME chain and its A records, and nothing off the chain', async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'registry.npmjs.org': 'admit' } },
    upstream: {
      'registry.npmjs.org': [
        { type: 'CNAME', name: 'registry.npmjs.org', ttl: 300, data: 'npm.cdn.test' },
        { type: 'A', name: 'npm.cdn.test', ttl: 200_000, data: '104.16.0.1' },
        { type: 'A', name: 'npm.cdn.test', ttl: 60, data: '104.16.0.2' },
        { type: 'A', name: 'smuggled.test', ttl: 60, data: '6.6.6.6' },
      ],
    },
  });

  const handle = createQueryHandler(egress.deps);

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'Registry.NPMJS.org.', type: 'A' }),
  );

  expect(egress.admitted).toStrictEqual([
    {
      slot: 1,
      names: ['registry.npmjs.org', 'npm.cdn.test'],
      answers: [
        { address: '104.16.0.1', ttlS: 200_000 },
        { address: '104.16.0.2', ttlS: 60 },
      ],
    },
  ]);
});

test('#createQueryHandler caps each TTL of a reply at maxTtlS', async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'registry.npmjs.org': 'admit' } },
    upstream: {
      'registry.npmjs.org': [
        { type: 'CNAME', name: 'registry.npmjs.org', ttl: 600, data: 'npm.cdn.test' },
        { type: 'A', name: 'npm.cdn.test', ttl: 60, data: '104.16.0.1' },
      ],
    },
  });

  const handle = createQueryHandler({ ...egress.deps, maxTtlS: 300 });

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'registry.npmjs.org', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({
    answers: [{ ttl: 300 }, { ttl: 60 }],
  });
});

test('#createQueryHandler stops at a CNAME loop, and admits only the records on the chain', async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'a.test': 'admit' } },
    upstream: {
      'a.test': [
        { type: 'CNAME', name: 'a.test', ttl: 300, data: 'b.test' },
        { type: 'CNAME', name: 'b.test', ttl: 300, data: 'a.test' },
        { type: 'A', name: 'b.test', ttl: 300, data: '192.0.2.1' },
      ],
    },
  });

  const handle = createQueryHandler(egress.deps);

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'a.test', type: 'A' }),
  );

  expect(egress.admitted).toStrictEqual([
    { slot: 1, names: ['a.test', 'b.test'], answers: [{ address: '192.0.2.1', ttlS: 300 }] },
  ]);
});

test('#createQueryHandler forwards an admitted query of another type without a set write', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'admit' } } });
  const handle = createQueryHandler(egress.deps);
  const query = buildMockDnsQuery({ name: 'github.com', type: 'MX' });

  const reply = await handle({ address: '10.66.0.6', port: 5300 }, query);

  expect(reply).toStrictEqual(buildMockDnsReply(query));
  expect(egress.forwarded).toStrictEqual(['github.com']);
  expect(egress.admitted).toStrictEqual([]);
});

test('#createQueryHandler drops the addresses a public imp may not reach from every section of a screened reply', async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'rebind.test': 'screen' } },
    screened: ['10.250.77.1', '::ffff:a00:1', '10.0.0.53', '10.0.0.54'],
  });

  const handle = createQueryHandler({
    ...egress.deps,
    forward: (query) =>
      Promise.resolve(
        buildMockDnsReply(query, {
          answers: [
            { type: 'CNAME', name: 'rebind.test', ttl: 300, data: 'inside.test' },
            { type: 'A', name: 'inside.test', ttl: 60, data: '10.250.77.1' },
            { type: 'A', name: 'inside.test', ttl: 60, data: '93.184.215.14' },
            { type: 'AAAA', name: 'inside.test', ttl: 60, data: '::ffff:a00:1' },
            { type: 'AAAA', name: 'inside.test', ttl: 60, data: '2606:2800:21f:cb07::1' },
          ],
          authorities: [
            { type: 'A', name: 'ns.inside.test', ttl: 60, data: '10.0.0.53' },
            { type: 'A', name: 'ns2.inside.test', ttl: 60, data: '93.184.215.53' },
          ],
          additionals: [{ type: 'A', name: 'ns.inside.test', ttl: 60, data: '10.0.0.54' }],
        }),
      ),
  });

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'rebind.test', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({
    answers: [
      { type: 'CNAME', data: 'inside.test', ttl: 300 },
      { type: 'A', data: '93.184.215.14', ttl: 60 },
      { type: 'AAAA', data: '2606:2800:21f:cb07::1', ttl: 60 },
    ],
    authorities: [{ type: 'A', data: '93.184.215.53' }],
    additionals: [],
  });

  expect(egress.admitted).toStrictEqual([]);
});

test('#createQueryHandler replies only once the addresses are in nft', async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'github.com': 'admit' } },
    upstream: { 'github.com': [{ type: 'A', name: 'github.com', ttl: 60, data: '140.82.112.3' }] },
  });

  const reached = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const state = { replied: false };

  const handle = createQueryHandler({
    ...egress.deps,
    writeAnswers: () => {
      reached.resolve();

      return written.promise;
    },
  });

  const reply = (async () => {
    await handle(
      { address: '10.66.0.6', port: 5300 },
      buildMockDnsQuery({ name: 'github.com', type: 'A' }),
    );

    state.replied = true;
  })();

  await reached.promise;

  const beforeWritten = state.replied;

  written.resolve();

  await reply;

  expect(beforeWritten).toBeFalse();
  expect(state.replied).toBeTrue();
});

test("#createQueryHandler never writes the answer of an old imp's query that returns after a new imp holds its slot", async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'github.com': 'admit' } },
    upstream: { 'github.com': [{ type: 'A', name: 'github.com', ttl: 60, data: '140.82.112.3' }] },
  });

  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();

  const handle = createQueryHandler({
    ...egress.deps,
    forward: async (query) => {
      reached.resolve();

      await held.promise;

      return egress.deps.forward(query);
    },
  });

  const reply = handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  await reached.promise;

  egress.replaceLease(1, 'imp-replacement');
  held.resolve();

  await reply;

  expect(egress.admitted).toStrictEqual([]);
});

test('#createQueryHandler refuses a denied name with EDE 18, and never sends it upstream', async () => {
  const egress = createStubEgressService({ verdicts: { 1: {} } });
  const handle = createQueryHandler(egress.deps);

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'example.org', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({
    rcode: 'REFUSED',
    questions: [{ name: 'example.org', type: 'A', class: 'IN' }],
  });

  // option 15, two bytes long, info code 18
  expect(Buffer.from(reply.subarray(-6)).toString('hex')).toBe('000f00020012');
  expect(egress.forwarded).toStrictEqual([]);
});

test('#createQueryHandler refuses a denied name with no OPT record when the query had none', async () => {
  const egress = createStubEgressService({ verdicts: { 1: {} } });
  const handle = createQueryHandler(egress.deps);

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'example.org', type: 'A', edns: false }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({
    rcode: 'REFUSED',
    additionals: [],
  });
});

test.each(['10.66.0.7', '10.66.0.5', '10.66.0.2', '192.0.2.1'])(
  '#createQueryHandler refuses a query from %p, which is no guest with an imp',
  async (source) => {
    const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'admit' } } });
    const handle = createQueryHandler(egress.deps);

    const reply = await handle(
      { address: source, port: 5300 },
      buildMockDnsQuery({ name: 'github.com', type: 'A' }),
    );

    expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({ rcode: 'REFUSED' });
    expect(egress.forwarded).toStrictEqual([]);
  },
);

test('#createQueryHandler refuses a query with two questions, and never sends it upstream', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'admit' } } });
  const handle = createQueryHandler(egress.deps);
  const single = buildMockDnsQuery({ name: 'github.com', type: 'A', edns: false });
  const twice = Uint8Array.from([...single, ...single.subarray(12)]);

  twice[5] = 2;

  const reply = await handle({ address: '10.66.0.6', port: 5300 }, twice);

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({ rcode: 'REFUSED' });
  expect(egress.forwarded).toStrictEqual([]);
});

test('#createQueryHandler answers AAAA with no data and never sends it upstream when imps have no IPv6', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'admit' } } });
  const handle = createQueryHandler(egress.deps);

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'AAAA' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({ rcode: 'NOERROR', answers: [] });
  expect(egress.forwarded).toStrictEqual([]);
  expect(egress.admitted).toStrictEqual([]);
});

test('#createQueryHandler admits an allowed AAAA answer as it does an A one when imps have IPv6', async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'registry.npmjs.org': 'admit' } },
    upstream: {
      'registry.npmjs.org': [
        { type: 'CNAME', name: 'registry.npmjs.org', ttl: 300, data: 'npm.cdn.test' },
        { type: 'AAAA', name: 'npm.cdn.test', ttl: 60, data: '2606:4700::6810:1' },
        { type: 'A', name: 'npm.cdn.test', ttl: 60, data: '104.16.0.1' },
      ],
    },
  });

  const handle = createQueryHandler({ ...egress.deps, ipv6: true });

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'registry.npmjs.org', type: 'AAAA' }),
  );

  expect(egress.admitted).toStrictEqual([
    {
      slot: 1,
      names: ['registry.npmjs.org', 'npm.cdn.test'],
      answers: [{ address: '2606:4700::6810:1', ttlS: 60 }],
    },
  ]);
});

test('#createQueryHandler forwards the name of a host the broker serves, and adds nothing', async () => {
  const egress = createStubEgressService({
    verdicts: { 1: { 'api.github.com': 'answer' } },
    upstream: {
      'api.github.com': [{ type: 'A', name: 'api.github.com', ttl: 60, data: '140.82.112.6' }],
    },
  });

  const handle = createQueryHandler(egress.deps);

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'api.github.com', type: 'A' }),
  );

  expect(egress.forwarded).toStrictEqual(['api.github.com']);
  expect(egress.admitted).toStrictEqual([]);
});

test('#createQueryHandler refuses a slot past its burst', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'answer' } } });

  const handle = createQueryHandler({
    ...egress.deps,
    readRate: () => ({ size: 2, refillMs: 1000 }),
  });

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  const limited = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(limited))).toMatchObject({ rcode: 'REFUSED' });
});

test('#createQueryHandler gives the next lease of a slot a full bucket', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'answer' } } });

  const handle = createQueryHandler({
    ...egress.deps,
    readRate: () => ({ size: 1, refillMs: 1_000_000 }),
  });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A' });

  await handle({ address: '10.66.0.6', port: 5300 }, query);

  egress.replaceLease(1, 'imp-1');

  const reply = await handle({ address: '10.66.0.6', port: 5300 }, query);

  expect(reply).toStrictEqual(buildMockDnsReply(query));
});

test('#createQueryHandler forgets the bucket of a lease, so a lease of the same ID starts full', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'answer' } } });

  const handle = createQueryHandler({
    ...egress.deps,
    readRate: () => ({ size: 1, refillMs: 1_000_000 }),
  });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A' });

  await handle({ address: '10.66.0.6', port: 5300 }, query);

  handle.forgetLease('lease-1-0');

  const reply = await handle({ address: '10.66.0.6', port: 5300 }, query);

  expect(reply).toStrictEqual(buildMockDnsReply(query));
});

test('#createQueryHandler refuses a query from a guest whose lease retired, with EDE 18', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'answer' } } });
  const handle = createQueryHandler(egress.deps);
  const query = buildMockDnsQuery({ name: 'github.com', type: 'A' });
  const noData = buildMockDnsReply(query);

  egress.retireLease(1);

  const reply = await handle({ address: '10.66.0.6', port: 5300 }, query);

  // RFC 8914: an OPT record with extended error 18, Prohibited, after the question
  expect(reply).toStrictEqual(
    Uint8Array.from([
      ...noData.slice(0, 3),
      0x85,
      ...noData.slice(4, 11),
      1,
      ...noData.slice(12),
      0,
      0,
      41,
      16,
      0,
      0,
      0,
      0,
      0,
      0,
      6,
      0,
      15,
      0,
      2,
      0,
      18,
    ]),
  );
});

test.each([
  ['answer', 'A', 'imp-replacement'],
  ['screen', 'A', 'imp-replacement'],
  ['admit', 'A', 'imp-replacement'],
  ['admit', 'MX', 'imp-replacement'],
  ['answer', 'A', 'imp-1'],
  ['screen', 'A', 'imp-1'],
  ['admit', 'A', 'imp-1'],
  ['admit', 'MX', 'imp-1'],
] as const)(
  '#createQueryHandler answers SERVFAIL to a %s %s query whose lease was replaced by a lease of %s while the upstream held its reply',
  async (verdict, type, replacementImp) => {
    const egress = createStubEgressService({
      verdicts: { 1: { 'github.com': verdict } },
      upstream: {
        'github.com': [{ type: 'A', name: 'github.com', ttl: 60, data: '140.82.112.3' }],
      },
    });

    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();

    const handle = createQueryHandler({
      ...egress.deps,
      forward: async (query) => {
        reached.resolve();

        await held.promise;

        return egress.deps.forward(query);
      },
    });

    const query = buildMockDnsQuery({ name: 'github.com', type, id: 7 });
    const reply = handle({ address: '10.66.0.6', port: 5300 }, query);

    await reached.promise;

    egress.replaceLease(1, replacementImp);
    held.resolve();

    const noData = buildMockDnsReply(query);

    const answered = await reply;

    // the same reply with the rcode of SERVFAIL
    expect(answered).toStrictEqual(
      Uint8Array.from(noData, (byte, index) => (index === 3 ? 0x82 : byte)),
    );

    expect(egress.admitted).toStrictEqual([]);
  },
);

test('#createQueryHandler answers a slot past its burst again once its bucket refills', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'answer' } } });

  const handle = createQueryHandler({
    ...egress.deps,
    readRate: () => ({ size: 2, refillMs: 1000 }),
  });

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  const limited = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  egress.advance(1000);

  const refilled = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(limited))).toMatchObject({ rcode: 'REFUSED' });
  expect(dnsPacket.decode(Buffer.from(refilled))).toMatchObject({ rcode: 'NOERROR' });
});

test('#createQueryHandler refuses a rate-limited query plainly, with no EDE 18', async () => {
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'answer' } } });

  const handle = createQueryHandler({
    ...egress.deps,
    readRate: () => ({ size: 1, refillMs: 1000 }),
  });

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  const limited = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(limited))).toMatchObject({
    rcode: 'REFUSED',
    additionals: [],
  });
});

test("#createQueryHandler keeps each slot's rate its own", async () => {
  const egress = createStubEgressService({
    verdicts: { 0: { 'github.com': 'answer' }, 1: { 'github.com': 'answer' } },
  });

  const handle = createQueryHandler({
    ...egress.deps,
    readRate: () => ({ size: 1, refillMs: Infinity }),
  });

  await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  const other = await handle(
    { address: '10.66.0.2', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(other))).toMatchObject({ rcode: 'NOERROR' });
});

test("#createQueryHandler answers a peer's name itself, with authority, whatever the policy refuses", async () => {
  const egress = createStubEgressService({
    verdicts: { 1: {} },
    networks: ['lab'],
    members: [
      buildMockNetworkMember({ network: 'lab', name: 'box', slot: 1, guestIp: '10.66.0.6' }),
      buildMockNetworkMember({ network: 'lab', name: 'web', slot: 0, guestIp: '10.66.0.2' }),
    ],
  });

  const handle = createQueryHandler(egress.deps);

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'Web.Lab.Internal.', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({
    rcode: 'NOERROR',
    flag_aa: true,
    answers: [{ type: 'A', name: 'web.lab.internal', data: '10.66.0.2' }],
  });

  expect(egress.forwarded).toStrictEqual([]);
});

test("#createQueryHandler answers AAAA for a peer's name with no data, and never sends it upstream, with IPv6", async () => {
  const egress = createStubEgressService({
    verdicts: { 1: {} },
    networks: ['lab'],
    members: [
      buildMockNetworkMember({ network: 'lab', name: 'box', slot: 1, guestIp: '10.66.0.6' }),
      buildMockNetworkMember({ network: 'lab', name: 'web', slot: 0, guestIp: '10.66.0.2' }),
    ],
  });

  const handle = createQueryHandler({ ...egress.deps, ipv6: true });

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'web.lab.internal', type: 'AAAA' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({ rcode: 'NOERROR', answers: [] });
  expect(egress.forwarded).toStrictEqual([]);
});

test.each([
  ['10.66.0.10', 'web.lab.internal'],
  ['10.66.0.6', 'nobody.lab.internal'],
])(
  '#createQueryHandler answers %p NXDOMAIN for %p, a network name it may not see, and never sends it upstream',
  async (source, name) => {
    const egress = createStubEgressService({
      verdicts: { 1: {}, 2: {} },
      networks: ['lab'],
      members: [
        buildMockNetworkMember({ network: 'lab', name: 'box', slot: 1, guestIp: '10.66.0.6' }),
        buildMockNetworkMember({ network: 'lab', name: 'web', slot: 0, guestIp: '10.66.0.2' }),
      ],
    });

    const handle = createQueryHandler(egress.deps);

    const reply = await handle(
      { address: source, port: 5300 },
      buildMockDnsQuery({ name, type: 'A' }),
    );

    expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({ rcode: 'NXDOMAIN' });
    expect(egress.forwarded).toStrictEqual([]);
  },
);

test('#createQueryHandler answers SERVFAIL and logs why when no upstream answers', async () => {
  const logs = captureImpdLogs();
  const egress = createStubEgressService({ verdicts: { 1: { 'github.com': 'admit' } } });

  const handle = createQueryHandler({
    ...egress.deps,
    forward: () => Promise.reject(new Error('no upstream resolver answered')),
  });

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({ rcode: 'SERVFAIL' });

  expect(logs).toStrictEqual([
    'WARNING impd.egress github.com for slot 1: no upstream resolver answered',
  ]);
});

test('#createQueryHandler answers SERVFAIL and logs why when the set cannot take the answer', async () => {
  const logs = captureImpdLogs();

  const egress = createStubEgressService({
    verdicts: { 1: { 'github.com': 'admit' } },
    upstream: { 'github.com': [{ type: 'A', name: 'github.com', ttl: 60, data: '140.82.112.3' }] },
  });

  const handle = createQueryHandler({
    ...egress.deps,
    writeAnswers: () => Promise.reject(new Error('nft exited 1: set is full')),
  });

  const reply = await handle(
    { address: '10.66.0.6', port: 5300 },
    buildMockDnsQuery({ name: 'github.com', type: 'A' }),
  );

  expect(dnsPacket.decode(Buffer.from(reply))).toMatchObject({ rcode: 'SERVFAIL' });

  expect(logs).toStrictEqual([
    'WARNING impd.egress github.com for slot 1: nft exited 1: set is full',
  ]);
});

test('#startResolverServer answers over UDP, through an upstream whose truncated reply goes again over TCP', async () => {
  const ports = claimFreePorts(2);

  const egress = createStubEgressService({
    subnet: '127.0.0.0/16',
    verdicts: { 0: { 'registry.npmjs.org': 'admit' } },
  });

  const upstream = await startStubDnsUpstream({
    port: ports.take(),
    answers: [{ type: 'A', name: 'registry.npmjs.org', ttl: 60, data: '104.16.0.1' }],
    udp: 'truncate',
  });

  const handle = createQueryHandler({
    ...egress.deps,
    forward: createDnsForward(['127.0.0.1'], startRealTimer, upstream.port),
  });

  const server = await startResolverServer(
    ports.take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    handle,
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const reply = Promise.withResolvers<Uint8Array>();

  const client = await Bun.udpSocket({
    hostname: '127.0.0.2',
    socket: {
      data: (_socket, data) => {
        reply.resolve(new Uint8Array(data));
      },
    },
  });

  onTestFinished(() => {
    client.close();
  });

  client.send(
    buildMockDnsQuery({ name: 'registry.npmjs.org', type: 'A', id: 7 }),
    server.port,
    '127.0.0.1',
  );

  const received = await reply.promise;

  expect(dnsPacket.decode(Buffer.from(received))).toMatchObject({
    id: 7,
    answers: [{ type: 'A', data: '104.16.0.1' }],
  });

  expect(upstream.queries.map((query) => query.transport)).toStrictEqual(['udp', 'tcp']);
});

test('#startResolverServer answers a TCP query that comes in two writes', async () => {
  const egress = createStubEgressService({
    subnet: '127.0.0.0/16',
    verdicts: { 0: { 'github.com': 'answer' } },
    upstream: { 'github.com': [{ type: 'A', name: 'github.com', ttl: 60, data: '140.82.112.3' }] },
  });

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    createQueryHandler(egress.deps),
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 7 });
  const length = Buffer.alloc(2);
  const framed = Promise.withResolvers<Buffer>();

  length.writeUInt16BE(query.byteLength, 0);

  const socket = connect(
    { host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' },
    () => {
      socket.write(length);
      socket.write(query);
    },
  );

  onTestFinished(() => {
    socket.destroy();
  });

  socket.on('data', (chunk: Buffer) => {
    framed.resolve(chunk);
  });

  const received = await framed.promise;

  const reply = buildMockDnsReply(query, {
    answers: [{ type: 'A', name: 'github.com', ttl: 60, data: '140.82.112.3' }],
  });

  const expected = Buffer.alloc(2 + reply.byteLength);

  expected.writeUInt16BE(reply.byteLength, 0);
  expected.set(reply, 2);

  expect(received).toStrictEqual(expected);
});

test('#startResolverServer finishes pending replies after a TCP client ends its writes', async () => {
  const query = buildMockDnsQuery({ name: 'peach.test', type: 'A', id: 17 });
  const reply = buildMockDnsReply(query);

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    async () => {
      // A database lookup can finish after the resolver receives the client's FIN.
      await setImmediate();
      await setImmediate();

      return reply;
    },
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const client = connect({ host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' });

  onTestFinished(() => {
    client.destroy();
  });

  const chunks: Buffer[] = [];

  client.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  const ended = once(client, 'end');
  const frame = Buffer.concat([Buffer.from([0, query.byteLength]), query]);

  client.end(Buffer.concat([frame, frame]));

  await ended;

  const expected = Buffer.concat([Buffer.from([0, reply.byteLength]), reply]);

  expect(Buffer.concat(chunks)).toStrictEqual(Buffer.concat([expected, expected]));
});

test('#startResolverServer answers each of several TCP queries that share one write', async () => {
  const egress = createStubEgressService({
    subnet: '127.0.0.0/16',
    verdicts: { 0: { 'a.test': 'answer', 'b.test': 'answer' } },
  });

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    createQueryHandler(egress.deps),
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const queries = [
    buildMockDnsQuery({ name: 'a.test', type: 'A', id: 1 }),
    buildMockDnsQuery({ name: 'b.test', type: 'A', id: 2 }),
  ];

  const framed = Buffer.concat(
    queries.map((query) => {
      const message = Buffer.alloc(2 + query.byteLength);

      message.writeUInt16BE(query.byteLength, 0);
      message.set(query, 2);

      return message;
    }),
  );

  const socket = connect(
    { host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' },
    () => {
      socket.write(framed);
    },
  );

  onTestFinished(() => {
    socket.destroy();
  });

  await waitFor(() => {
    expect(egress.forwarded).toHaveLength(2);
  });

  expect(egress.forwarded.toSorted()).toStrictEqual(['a.test', 'b.test']);
});

test("#startResolverServer closes at once a TCP client past its slot's cap, and serves another slot's", async () => {
  const egress = createStubEgressService({
    subnet: '127.0.0.0/16',
    verdicts: { 0: { 'github.com': 'answer' }, 1: { 'github.com': 'answer' } },
  });

  // UDP and TCP on one number: a picked port, not 0
  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    createQueryHandler(egress.deps),
    {
      now: Date.now,
      startTimer: startRealTimer,
      log: buildImpdLog('egress'),
      limits: { maxOpenS: 60, maxPerSlot: 2 },
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 7 });
  const framed = Buffer.alloc(2 + query.byteLength);

  framed.writeUInt16BE(query.byteLength, 0);
  framed.set(query, 2);

  const outcomes = await Promise.all(
    ['127.0.0.2', '127.0.0.2', '127.0.0.2', '127.0.0.6'].map((from) => {
      const outcome = Promise.withResolvers<'answered' | 'closed'>();

      const socket = connect({ host: '127.0.0.1', port: server.port, localAddress: from }, () => {
        socket.write(framed);
      });

      onTestFinished(() => {
        socket.destroy();
      });

      socket.on('error', () => {});

      socket.once('data', () => {
        outcome.resolve('answered');
      });

      socket.once('close', () => {
        outcome.resolve('closed');
      });

      return outcome.promise;
    }),
  );

  expect(outcomes.slice(0, 3).toSorted()).toStrictEqual(['answered', 'answered', 'closed']);
  expect(outcomes[3]).toBe('answered');
});

test('#startResolverServer serves a TCP client of the next lease of a slot while the last lease holds the whole cap', async () => {
  const egress = createStubEgressService({
    subnet: '127.0.0.0/16',
    verdicts: { 0: { 'github.com': 'answer' } },
  });

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    egress.deps.findLease,
    createQueryHandler(egress.deps),
    {
      now: Date.now,
      startTimer: startRealTimer,
      log: buildImpdLog('egress'),
      limits: { maxOpenS: 60, maxPerSlot: 1 },
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 7 });
  const framed = Buffer.alloc(2 + query.byteLength);

  framed.writeUInt16BE(query.byteLength, 0);
  framed.set(query, 2);

  const ask = () => {
    const outcome = Promise.withResolvers<'answered' | 'closed'>();

    const socket = connect(
      { host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' },
      () => {
        socket.write(framed);
      },
    );

    onTestFinished(() => {
      socket.destroy();
    });

    socket.on('error', () => {});

    socket.once('data', () => {
      outcome.resolve('answered');
    });

    socket.once('close', () => {
      outcome.resolve('closed');
    });

    return outcome.promise;
  };

  // the first client stays open, and holds the cap of its lease
  await ask();

  egress.replaceLease(0, 'imp-0');

  const second = await ask();

  expect(second).toBe('answered');
});

test('#startResolverServer defaults to 10 s open for a TCP client and 16 clients to a slot', () => {
  expect(DEFAULT_TCP_LIMITS).toStrictEqual({ maxOpenS: 10, maxPerSlot: 16 });
});

test('#startResolverServer closes at once the 17th TCP client of a slot without limits given', async () => {
  const egress = createStubEgressService({
    subnet: '127.0.0.0/16',
    verdicts: { 0: { 'github.com': 'answer' } },
  });

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    createQueryHandler(egress.deps),
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 7 });
  const framed = Buffer.alloc(2 + query.byteLength);

  framed.writeUInt16BE(query.byteLength, 0);
  framed.set(query, 2);

  const outcomes = await Promise.all(
    Array.from({ length: 17 }, () => {
      const outcome = Promise.withResolvers<'answered' | 'closed'>();

      const socket = connect(
        { host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' },
        () => {
          socket.write(framed);
        },
      );

      onTestFinished(() => {
        socket.destroy();
      });

      socket.on('error', () => {});

      socket.once('data', () => {
        outcome.resolve('answered');
      });

      socket.once('close', () => {
        outcome.resolve('closed');
      });

      return outcome.promise;
    }),
  );

  expect(outcomes.filter((outcome) => outcome === 'closed')).toHaveLength(1);
});

test('#startResolverServer closes a TCP client 10 s after it connects, even one that just got a reply', async () => {
  const clock = createFakeClock();

  const egress = createStubEgressService({
    subnet: '127.0.0.0/16',
    verdicts: { 0: { 'github.com': 'answer' } },
  });

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    createQueryHandler(egress.deps),
    {
      now: clock.now,
      limits: { maxOpenS: 10, maxPerSlot: 2 },
      startTimer: clock.schedule,
      log: buildImpdLog('egress'),
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const closed = Promise.withResolvers<void>();
  const idle = connect({ host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' });

  onTestFinished(() => {
    idle.destroy();
  });

  idle.on('error', () => {});

  idle.once('close', () => {
    closed.resolve();
  });

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
  });

  clock.advance(1);

  const later = connect({ host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' });

  onTestFinished(() => {
    later.destroy();
  });

  const laterClosed = Promise.withResolvers<void>();

  later.once('close', () => {
    laterClosed.resolve();
  });

  await waitFor(() => {
    expect(clock.countPending()).toBe(2);
  });

  clock.advance(9999);

  await closed.promise;

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 7 });
  const framed = Buffer.alloc(2 + query.byteLength);
  const reply = Promise.withResolvers<Buffer>();

  framed.writeUInt16BE(query.byteLength, 0);
  framed.set(query, 2);

  later.once('data', (chunk: Buffer) => {
    reply.resolve(chunk);
  });

  later.write(framed);

  const answered = await reply.promise;

  clock.advance(1);

  await expect(laterClosed.promise).toResolve();

  expect(clock.delays).toStrictEqual([10_000, 10_000]);
  expect(idle.destroyed).toBeTrue();
  expect(answered.subarray(2)).toStrictEqual(Buffer.from(buildMockDnsReply(query)));
});

test('#startResolverServer cancels the pending close of a TCP client that leaves before its limit', async () => {
  const clock = createFakeClock();
  const egress = createStubEgressService({ subnet: '127.0.0.0/16', verdicts: {} });

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    createQueryHandler(egress.deps),
    { now: clock.now, startTimer: clock.schedule, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const client = connect({ host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' });

  onTestFinished(() => {
    client.destroy();
  });

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
  });

  client.destroy();

  await waitFor(() => {
    expect(clock.countPending()).toBe(0);
  });
});

test('#startResolverServer stays up when a guest goes before its reply, and logs the ICMP error', async () => {
  const ports = claimFreePorts(1);
  const logs = captureImpdLogs();
  const errors: unknown[] = [];
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const report = createSocketErrorReport(() => 0, buildImpdLog('egress'));

  const server = await startResolverServer(
    ports.take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    async (_source, message) => {
      reached.resolve();

      await released.promise;

      return message;
    },
    {
      now: Date.now,
      startTimer: startRealTimer,
      log: buildImpdLog('egress'),
      reportError: (...args) => {
        errors.push(args.at(-1));

        report(...args);
      },
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const gone = await Bun.udpSocket({ hostname: '127.0.0.2' });

  onTestFinished(() => {
    gone.close();
  });

  gone.send(buildMockDnsQuery({ name: 'a.example', type: 'A' }), server.port, '127.0.0.1');

  await reached.promise;

  gone.close();
  released.resolve();

  await waitFor(() => {
    expect(errors).not.toBeEmpty();
  });

  const reply = Promise.withResolvers<Uint8Array>();

  const client = await Bun.udpSocket({
    hostname: '127.0.0.2',
    socket: {
      data: (_socket, data) => {
        reply.resolve(new Uint8Array(data));
      },
    },
  });

  onTestFinished(() => {
    client.close();
  });

  const query = buildMockDnsQuery({ name: 'b.example', type: 'A' });

  client.send(query, server.port, '127.0.0.1');

  const answered = await reply.promise;

  expect(answered).toStrictEqual(query);

  expect(logs).toStrictEqual([
    'WARNING impd.egress resolver socket: ECONNREFUSED: connection refused, recv',
  ]);
});

test('#startResolverServer logs a reply that the kernel refuses after a guest went, and answers the next query', async () => {
  const ports = claimFreePorts(1);
  const logs = captureImpdLogs();
  const reached: string[] = [];
  const released = Promise.withResolvers<void>();

  const server = await startResolverServer(
    ports.take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    async (_source, message) => {
      const name = dnsPacket.decode(Buffer.from(message)).questions?.[0]?.name ?? '';

      reached.push(name);

      if (name !== 'c.example') {
        await released.promise;
      }

      return message;
    },
    {
      now: () => 0,
      startTimer: startRealTimer,
      log: buildImpdLog('egress'),
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const gone = await Bun.udpSocket({ hostname: '127.0.0.2' });

  onTestFinished(() => {
    gone.close();
  });

  const replies: Uint8Array[] = [];

  const client = await Bun.udpSocket({
    hostname: '127.0.0.2',
    socket: {
      data: (_socket, data) => {
        replies.push(new Uint8Array(data));
      },
    },
  });

  onTestFinished(() => {
    client.close();
  });

  gone.send(buildMockDnsQuery({ name: 'a.example', type: 'A' }), server.port, '127.0.0.1');

  await waitFor(() => {
    expect(reached).toStrictEqual(['a.example']);
  });

  client.send(buildMockDnsQuery({ name: 'b.example', type: 'A' }), server.port, '127.0.0.1');

  await waitFor(() => {
    expect(reached).toStrictEqual(['a.example', 'b.example']);
  });

  gone.close();
  released.resolve();

  await waitFor(() => {
    expect(logs).toStrictEqual([
      'WARNING impd.egress resolver socket: ECONNREFUSED: connection refused, send',
    ]);
  });

  const query = buildMockDnsQuery({ name: 'c.example', type: 'A' });

  client.send(query, server.port, '127.0.0.1');

  await waitFor(() => {
    expect(replies).toStrictEqual([query]);
  });
});

test('#startResolverServer holds a refused reply until the clock it was given has gone a minute on', async () => {
  const ports = claimFreePorts(1);
  const logs = captureImpdLogs();
  const clock = createFakeClock({ startMs: Date.UTC(2026, 0, 1) });
  const readsMs: number[] = [];
  const reached: string[] = [];

  const gates = new Map<string, PromiseWithResolvers<void>>();

  for (const name of ['a.example', 'b.example', 'c.example']) {
    gates.set(name, Promise.withResolvers<void>());
  }

  const server = await startResolverServer(
    ports.take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    async (_source, message) => {
      const name = dnsPacket.decode(Buffer.from(message)).questions?.[0]?.name ?? '';

      reached.push(name);

      await gates.get(name)?.promise;

      return message;
    },
    {
      now: () => {
        const nowMs = clock.now();

        readsMs.push(nowMs);

        return nowMs;
      },
      startTimer: startRealTimer,
      log: buildImpdLog('egress'),
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const refuseReplyTo = async (name: string): Promise<void> => {
    const gone = await Bun.udpSocket({ hostname: '127.0.0.2' });

    onTestFinished(() => {
      gone.close();
    });

    gone.send(buildMockDnsQuery({ name, type: 'A' }), server.port, '127.0.0.1');

    // the handler holds the reply until the guest has gone
    await waitFor(() => {
      expect(reached).toContain(name);
    });

    gone.close();
    gates.get(name)?.resolve();
  };

  await refuseReplyTo('a.example');

  await waitFor(() => {
    expect(readsMs).toHaveLength(1);
  });

  clock.advance(59_999);

  await refuseReplyTo('b.example');

  await waitFor(() => {
    expect(readsMs).toHaveLength(2);
  });

  clock.advance(1);

  await refuseReplyTo('c.example');

  await waitFor(() => {
    expect(readsMs).toHaveLength(3);
  });

  expect(readsMs).toStrictEqual([
    Date.UTC(2026, 0, 1),
    Date.UTC(2026, 0, 1, 0, 0, 59, 999),
    Date.UTC(2026, 0, 1, 0, 1),
  ]);

  expect(logs).toStrictEqual([
    'WARNING impd.egress resolver socket: ECONNREFUSED: connection refused, recv',
    'WARNING impd.egress resolver socket: ECONNREFUSED: connection refused, recv (1 more since the last)',
  ]);
});

test('#startResolverServer reports a TCP query whose handler fails, and answers the next one', async () => {
  const ports = claimFreePorts(1);
  const errors: unknown[] = [];

  const server = await startResolverServer(
    ports.take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    (_source, message) => {
      const name = dnsPacket.decode(Buffer.from(message)).questions?.[0]?.name;

      if (name === 'broken.example') {
        return Promise.reject(new Error('the policy store is gone'));
      }

      return Promise.resolve(message);
    },
    {
      now: Date.now,
      startTimer: startRealTimer,
      log: buildImpdLog('egress'),
      reportError: (...args) => {
        errors.push(args.at(-1));
      },
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const received = Promise.withResolvers<Buffer>();
  const client = connect({ host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' });

  onTestFinished(() => {
    client.destroy();
  });

  client.on('data', (chunk: Buffer) => {
    received.resolve(chunk);
  });

  const broken = buildMockDnsQuery({ name: 'broken.example', type: 'A' });
  const query = buildMockDnsQuery({ name: 'ok.example', type: 'A' });
  const framed = Buffer.alloc(4 + broken.byteLength + query.byteLength);

  framed.writeUInt16BE(broken.byteLength, 0);
  framed.set(broken, 2);
  framed.writeUInt16BE(query.byteLength, 2 + broken.byteLength);
  framed.set(query, 4 + broken.byteLength);
  client.write(framed);

  const reply = await received.promise;

  const expected = Buffer.alloc(2 + query.byteLength);

  expected.writeUInt16BE(query.byteLength, 0);
  expected.set(query, 2);

  expect(reply).toStrictEqual(expected);
  expect(errors).toStrictEqual([new Error('the policy store is gone')]);
});

test.each([
  ['ECONNREFUSED: connection refused, send', 'ECONNREFUSED', false],
  ['EHOSTUNREACH: no route to host, send', 'EHOSTUNREACH', false],
  ['ENETUNREACH: network is unreachable, send', 'ENETUNREACH', false],
  ['EHOSTDOWN: host is down, recv', 'EHOSTDOWN', true],
])(
  '#createSocketErrorReport logs %p in the same minute as another socket error',
  (message, code, errqueue) => {
    const logs = captureImpdLogs();
    const report = createSocketErrorReport(() => 0, buildImpdLog('egress'));

    report(Object.assign(new Error(message), { code, errqueue }));

    report(
      Object.assign(new Error('ENOBUFS: no buffer space available, send'), { code: 'ENOBUFS' }),
    );

    expect(logs).toStrictEqual([
      `WARNING impd.egress resolver socket: ${message}`,
      'WARNING impd.egress resolver socket: ENOBUFS: no buffer space available, send',
    ]);
  },
);

test('#createSocketErrorReport logs a refused reply once a minute at most, with a count of the rest', () => {
  const logs = captureImpdLogs();
  const clock = createFakeClock();
  const report = createSocketErrorReport(clock.now, buildImpdLog('egress'));

  const refused = Object.assign(new Error('ECONNREFUSED: connection refused, send'), {
    code: 'ECONNREFUSED',
  });

  report(refused);
  report(refused);
  report(refused);

  clock.advance(60_000);

  report(refused);

  expect(logs).toStrictEqual([
    'WARNING impd.egress resolver socket: ECONNREFUSED: connection refused, send',
    'WARNING impd.egress resolver socket: ECONNREFUSED: connection refused, send (2 more since the last)',
  ]);
});

test('#createSocketErrorReport logs another socket error once a minute at most, with a count of the rest', () => {
  const logs = captureImpdLogs();
  const clock = createFakeClock();
  const report = createSocketErrorReport(clock.now, buildImpdLog('egress'));

  const other = Object.assign(new Error('ENOBUFS: no buffer space available, send'), {
    code: 'ENOBUFS',
  });

  report(other);

  clock.advance(30_000);

  report(other);
  report(other);

  clock.advance(30_000);

  report(other);

  expect(logs).toStrictEqual([
    'WARNING impd.egress resolver socket: ENOBUFS: no buffer space available, send',
    'WARNING impd.egress resolver socket: ENOBUFS: no buffer space available, send (2 more since the last)',
  ]);
});

test('#createSocketErrorReport logs an error that carries no code', () => {
  const logs = captureImpdLogs();
  const report = createSocketErrorReport(() => 0, buildImpdLog('egress'));

  report('socket closed');

  expect(logs).toStrictEqual(['WARNING impd.egress resolver socket: socket closed']);
});

test('#startResolverServer drainSource drops the reply of a query that was in flight, and serves the address again after', async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();

  // the first query waits for the gate; each reply echoes its query
  const answerQuery: QueryHandler = async (_source, message) => {
    if (message[1] === 1) {
      entered.resolve();

      await gate.promise;
    }

    return message;
  };

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    answerQuery,
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const replies: number[] = [];
  const secondReply = Promise.withResolvers<void>();

  const client = await Bun.udpSocket({
    hostname: '127.0.0.2',
    socket: {
      data: (_socket, data) => {
        replies.push(data[1] ?? 0);

        if (data[1] === 2) {
          secondReply.resolve();
        }
      },
    },
  });

  onTestFinished(() => {
    client.close();
  });

  client.send(
    buildMockDnsQuery({ name: 'github.com', type: 'A', id: 1 }),
    server.port,
    '127.0.0.1',
  );

  await entered.promise;

  const draining = server.drainSource('127.0.0.2');

  gate.resolve();

  await draining;

  client.send(
    buildMockDnsQuery({ name: 'github.com', type: 'A', id: 2 }),
    server.port,
    '127.0.0.1',
  );

  await secondReply.promise;

  expect(replies).toStrictEqual([2]);
});

test('#startResolverServer reads no query of a guest whose lease is not open', async () => {
  const handled: string[] = [];

  const answerQuery: QueryHandler = (source, message) => {
    handled.push(source.address);

    return Promise.resolve(message);
  };

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  guests.retireLease(0);

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    guests.network.findLease,
    answerQuery,
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const answered = Promise.withResolvers<void>();

  const open = await Bun.udpSocket({
    hostname: '127.0.0.6',
    socket: {
      data: () => {
        answered.resolve();
      },
    },
  });

  const closed = await Bun.udpSocket({ hostname: '127.0.0.2', socket: { data: () => {} } });

  onTestFinished(() => {
    open.close();
    closed.close();
  });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 3 });

  closed.send(query, server.port, '127.0.0.1');
  open.send(query, server.port, '127.0.0.1');

  await answered.promise;

  expect(handled).toStrictEqual(['127.0.0.6']);
});

test('#startResolverServer drainSource fails when a query of the address is still unanswered at its limit', async () => {
  const entered = Promise.withResolvers<void>();

  // a handler that never answers
  const answerQuery: QueryHandler = () => {
    entered.resolve();

    return new Promise<Uint8Array>(() => {});
  };

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    answerQuery,
    {
      now: Date.now,
      log: buildImpdLog('egress'),
      startTimer: (fire) => {
        ignoreRejection(
          entered.promise.then(fire),
          'the test resolves this promise and never rejects it',
        );

        return () => {};
      },
    },
  );

  onTestFinished(() => {
    server.stop();
  });

  const client = await Bun.udpSocket({ hostname: '127.0.0.2', socket: { data: () => {} } });

  onTestFinished(() => {
    client.close();
  });

  client.send(
    buildMockDnsQuery({ name: 'github.com', type: 'A', id: 4 }),
    server.port,
    '127.0.0.1',
  );

  await entered.promise;

  await expect(server.drainSource('127.0.0.2')).rejects.toThrow(/over its limit/v);
});

test('#startResolverServer drainSource cuts the open TCP connection of the address', async () => {
  const egress = createStubEgressService({ subnet: '127.0.0.0/16', verdicts: {} });

  const server = await startResolverServer(
    claimFreePorts(1).take(),
    createStubGuestNetwork({ subnet: '127.0.0.0/16' }).network.findLease,
    createQueryHandler(egress.deps),
    { now: Date.now, startTimer: startRealTimer, log: buildImpdLog('egress') },
  );

  onTestFinished(() => {
    server.stop();
  });

  const closed = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();

  const socket = connect(
    { host: '127.0.0.1', port: server.port, localAddress: '127.0.0.2' },
    () => {
      opened.resolve();
    },
  );

  onTestFinished(() => {
    socket.destroy();
  });

  socket.on('close', () => {
    closed.resolve();
  });

  await opened.promise;

  await server.drainSource('127.0.0.2');

  await expect(closed.promise).toResolve();
});
