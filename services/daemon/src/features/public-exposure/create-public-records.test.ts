import { expect, onTestFinished, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import type { Imp } from '../../core/write-imp/imp';
import { buildHttpsTools } from '../../impd/build-https-tools';
import { buildImpdLog } from '../../impd/build-impd-log';
import { createStubCloudflareApi } from '../../test-utils/features/create-stub-cloudflare-api';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createCloudflareProvider } from '../https/dns/create-cloudflare-provider';
import { createPublicRecords } from './create-public-records';

async function setupTest() {
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });
  const outage = { isDown: false };

  network.use(
    http.get('https://api.cloudflare.com/client/v4/zones/:zoneId/dns_records', () =>
      outage.isDown
        ? HttpResponse.json(
            {
              success: false,
              errors: [{ code: 1000, message: 'DNS API down' }],
              messages: [],
              result: null,
            },
            { status: 500 },
          )
        : undefined,
    ),
    ...api.handlers,
  );

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const clock = createFakeClock({ startMs: 1_800_000_000_000 });
  const publicImps: Imp[] = [];

  const stopping = new AbortController();

  onTestFinished(() => {
    stopping.abort();
  });

  const deps = {
    dns: createCloudflareProvider({
      ...buildHttpsTools(),
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock,
    }),
    domain: 'imp.test',
    address: '203.0.113.7',
    listPublicImps: () => Promise.resolve([...publicImps]),
    nowMs: clock.now,
    log: buildImpdLog('public'),
    stopping: stopping.signal,
  };

  return {
    api,
    outage,
    clock,
    publicImps,
    stopping,
    logs: captureImpdLogs(),
    deps,
    records: createPublicRecords(deps),
    readNames: () => api.readRecords().map((record) => [record.name, record.content]),
  };
}

test('it keeps the records in line with the public imps, and leaves the rest', async () => {
  const ctx = await setupTest();

  const owner = 'impd public imps of imp.test';

  ctx.publicImps.push(buildMockCoreImp({ name: 'web', project: 'shop' }));

  await ctx.api.records.create({
    zone_id: 'z1',
    name: 'old.imp.test',
    content: '203.0.113.7',
    comment: owner,
  });

  await ctx.api.records.create({
    zone_id: 'z1',
    name: 'a.b.imp.test',
    content: '198.51.100.1',
    comment: owner,
  });

  await ctx.api.records.create({
    zone_id: 'z1',
    name: 'dev.imp.test',
    content: '100.64.0.9',
    comment: 'managed by impd',
  });

  await ctx.records.syncRecords();

  expect(
    ctx.api.readRecords().map((record) => [record.name, record.content, record.comment]),
  ).toIncludeSameMembers([
    ['a.b.imp.test', '198.51.100.1', owner],
    ['dev.imp.test', '100.64.0.9', 'managed by impd'],
    ['web--shop.imp.test', '203.0.113.7', owner],
  ]);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.public web--shop.imp.test points at 203.0.113.7 (public)',
    'INFO impd.public removed old.imp.test (no longer public)',
  ]);
});

test('it points a record of its own at the address the host has now', async () => {
  const ctx = await setupTest();

  ctx.publicImps.push(buildMockCoreImp({ name: 'web', project: null }));

  await ctx.api.records.create({
    zone_id: 'z1',
    name: 'web.imp.test',
    content: '198.51.100.1',
    comment: 'impd public imps of imp.test',
  });

  await ctx.records.syncRecords();

  expect(ctx.readNames()).toStrictEqual([['web.imp.test', '203.0.113.7']]);
});

test('it takes the records impd left on a host with no public address', async () => {
  const ctx = await setupTest();

  const records = createPublicRecords({ ...ctx.deps, address: null });
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.publicImps.push(imp);

  await ctx.api.records.create({
    zone_id: 'z1',
    name: 'web.imp.test',
    content: '203.0.113.7',
    comment: 'impd public imps of imp.test',
  });

  await records.syncRecords();

  expect([ctx.readNames(), records.findWarning(imp)]).toStrictEqual([[], null]);
});

test('it keeps the error of a failed pass', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.publicImps.push(imp);

  ctx.outage.isDown = true;

  await ctx.records.syncRecords();

  expect([ctx.records.readState(), ctx.records.findWarning(imp)]).toStrictEqual([
    {
      live: 0,
      error: 'Cloudflare GET /zones/z1/dns_records: 500 DNS API down',
      nextAt: new Date(1_800_000_600_000),
    },
    'the DNS record for web.imp.test is not written yet (Cloudflare GET /zones/z1/dns_records: 500 DNS API down); impd tries again every 10 minutes',
  ]);
});

test('it warns once about passes that fail alike', async () => {
  const ctx = await setupTest();

  ctx.outage.isDown = true;

  await ctx.records.syncRecords();
  await ctx.records.syncRecords();

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.public public records: Cloudflare GET /zones/z1/dns_records: 500 DNS API down',
  ]);
});

test('it writes the records on the scheduled pass after a failed one', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.publicImps.push(imp);

  ctx.outage.isDown = true;

  await ctx.records.syncRecords();

  ctx.outage.isDown = false;

  await ctx.records.runScheduledPass();

  expect([ctx.records.readState(), ctx.records.findWarning(imp), ctx.readNames()]).toStrictEqual([
    { live: 1, error: null, nextAt: new Date(1_800_000_600_000) },
    null,
    [['web.imp.test', '203.0.113.7']],
  ]);
});

test('it gives each imp the reason its own record failed', async () => {
  const ctx = await setupTest();

  const dns = {
    ...ctx.deps.dns,
    setA: (name: string) => Promise.reject(new Error(`no room for ${name}`)),
  };

  const records = createPublicRecords({ ...ctx.deps, dns });
  const docs = buildMockCoreImp({ id: 'imp-docs', name: 'docs', project: null });
  const web = buildMockCoreImp({ id: 'imp-web', name: 'web', project: null });

  ctx.publicImps.push(docs, web);

  await records.syncRecords();

  expect([
    records.findWarning(docs),
    records.findWarning(web),
    records.readState().error,
  ]).toStrictEqual([
    'the DNS record for docs.imp.test is not written yet (no room for docs.imp.test); impd tries again every 10 minutes',
    'the DNS record for web.imp.test is not written yet (no room for web.imp.test); impd tries again every 10 minutes',
    'no room for docs.imp.test; no room for web.imp.test',
  ]);
});

test('it writes the other records when one fails', async () => {
  const ctx = await setupTest();

  network.use(
    http.post('https://api.cloudflare.com/client/v4/zones/:zoneId/dns_records', async (info) => {
      const body: unknown = await info.request.clone().json();

      return JSON.stringify(body).includes('docs.imp.test')
        ? HttpResponse.json(
            {
              success: false,
              errors: [{ code: 9000, message: 'no such name' }],
              messages: [],
              result: null,
            },
            { status: 400 },
          )
        : undefined;
    }),
  );

  const docs = buildMockCoreImp({ id: 'imp-docs', name: 'docs', project: null });
  const web = buildMockCoreImp({ id: 'imp-web', name: 'web', project: null });

  ctx.publicImps.push(docs, web);

  await ctx.records.syncRecords();

  expect(ctx.readNames()).toStrictEqual([['web.imp.test', '203.0.113.7']]);
  expect(ctx.records.findWarning(web)).toBeNull();
  expect(ctx.records.findWarning(docs)).toInclude('400 no such name');
});

test('it reads the imps after each call, though a pass was under way', async () => {
  const ctx = await setupTest();

  const first = ctx.records.syncRecords();

  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.publicImps.push(imp);

  const second = ctx.records.syncRecords();
  const warning = ctx.records.findWarning(imp);

  await Promise.all([first, second]);

  expect(warning).toBe(
    'the DNS record for web.imp.test is not written yet: impd is writing it now',
  );

  expect(ctx.readNames()).toStrictEqual([['web.imp.test', '203.0.113.7']]);
});

test('it changes no record once impd stops', async () => {
  const ctx = await setupTest();

  ctx.publicImps.push(buildMockCoreImp({ name: 'web', project: null }));
  ctx.stopping.abort();

  await ctx.records.syncRecords();

  expect([ctx.api.requests, ctx.logs]).toStrictEqual([[], []]);
});
