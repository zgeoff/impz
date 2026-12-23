import { expect, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import {
  buildImagePaths,
  buildMockNewImage,
  createImage,
  createStubCloudflareApi,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import { buildStubCpuCgroups } from '@impz/daemon/test-utils/vm/build-stub-cpu-cgroups';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';
import { formatTop } from './top-command';

test('#formatTop lists the busiest imp first, with disk use, traffic, wakes and awake time', () => {
  const { diskUsage, ...idle } = buildMockImp({
    name: 'idle',
    state: 'running',
    diskMib: 8192,
    ramMib: 300,
    cpu: { limit: null, weight: 100 },
    resources: {
      wakeCount: 3,
      awakeMs: 90_000,
      sample: {
        measuredAt: new Date(0),
        since: new Date(0),
        cpuPercent: 2,
        cpuThrottledMs: 0,
        netRxBytes: 2048,
        netTxBytes: 10,
      },
    },
  });

  const busy = buildMockImp({
    name: 'busy',
    state: 'running',
    diskMib: 8192,
    ramMib: 300,
    cpu: { limit: 0.5, weight: 200 },
    diskUsage: { exclusiveBytes: 1203 * 1_048_576, isPartial: false, isUpperBound: true },
    resources: {
      wakeCount: 0,
      awakeMs: 7_200_000,
      sample: {
        measuredAt: new Date(0),
        since: new Date(0),
        cpuPercent: 50,
        cpuThrottledMs: 4000,
        netRxBytes: 2048,
        netTxBytes: 10,
      },
    },
  });

  const rows = formatTop([idle, busy])
    .split('\n')
    .map((row) => row.split(/\s{2,}/u));

  expect(rows).toStrictEqual([
    [
      'NAME',
      'STATE',
      'CPU',
      'WEIGHT',
      'THROTTLED',
      'RAM',
      'DISK',
      'NET IN',
      'NET OUT',
      'WAKES',
      'AWAKE',
    ],
    [
      'busy',
      'running',
      '50% / 0.5',
      '200',
      '4s',
      '300 MiB',
      '<=1.2 GiB / 8.0 GiB',
      '2.0 KiB',
      '10 B',
      '0',
      '2h 0m',
    ],
    ['idle', 'running', '2%', '100', '0s', '300 MiB', '- / 8.0 GiB', '2.0 KiB', '10 B', '3', '1m'],
  ]);
});

test('it prints the imp in impz top with its sampled throttling and weight', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const stub = buildStubCpuCgroups();
  const rootToken = faker.string.alphanumeric(32);

  const box = await startTestImpd(stack, {
    rootToken,
    cgroups: stub.cgroups,
    frozenClockMs: Date.parse('2026-10-02T12:00:00Z'),
  });

  await box.createTestImage('ubuntu');

  const created = await box.client.imps.create({ name: 'pr-142', cpuWeight: 50 });

  await box.client.imps.get({ name: 'pr-142' });

  box.advance(5000);
  stub.cpuStats.set(created.id, { usageUsec: 2_500_000, throttledUsec: 2_000_000 });

  await box.imps.sampleResources();

  const result = await runCLIInProcess({
    args: ['top', '--once'],
    env: { IMP_URL: box.url, IMP_TOKEN: rootToken },
  });

  const rows = result.stdout.split('\n').map((row) => row.split(/\s{2,}/u));

  expect(result.code).toBe(0);

  expect(rows[1]).toStrictEqual([
    'pr-142',
    'running',
    '50%',
    '50',
    '2s',
    '300 MiB',
    '- / 1.0 MiB',
    '0 B',
    '0 B',
    '0',
    '5s',
  ]);
});

test('#setCommand refuses a set with no change before any call', async () => {
  const result = await runCLIInProcess({
    args: ['set', 'box'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: impz set needs --cpu-limit, --cpu-weight, --cpus, --http-port, --project, --no-project or --label\n',
    code: 2,
  });
});

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  return box;
}

test('#setCommand points the imp’s URL at the port of --http-port', async () => {
  const box = await setupTest();

  await box.client.imps.create({ name: 'pr-142' });

  const result = await runCLIInProcess({
    args: ['set', 'pr-142', '--http-port', '3000'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'pr-142' });

  expect(result.code).toBe(0);
  expect(read.httpPort).toBe(3000);
});

test('#setCommand takes an imp out of its project for --no-project', async () => {
  const box = await setupTest();

  await box.client.imps.create({ name: 'pr-142', project: 'shop' });

  const result = await runCLIInProcess({
    args: ['set', 'shop/pr-142', '--no-project', '--json'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'pr-142' });

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ id: read.id, name: 'pr-142' });
  expect(read.project).toBeUndefined();
});

test('#setCommand moves an imp to a project and replaces its labels', async () => {
  const box = await setupTest();

  await box.client.imps.create({ name: 'pr-142', labels: { tier: 'web' } });

  const result = await runCLIInProcess({
    args: ['set', 'pr-142', '--project', 'shop', '--label', 'env=dev', '--label', 'team=a'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'shop/pr-142' });

  expect(result.code).toBe(0);
  expect(read.labels).toStrictEqual({ env: 'dev', team: 'a' });
});

test('#setCommand warns, and exits 0, when the public record of a moved imp is not written yet', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const cloudflare = createStubCloudflareApi({ tokens: ['another-token'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  // the DNS provider refuses impd's token; a closed ACME port keeps the certificate order on the host
  const box = await startImpdHost(stack, {
    env: {
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'refused-token',
      IMP_PUBLIC_IP: '203.0.113.7',
    },
  });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  await box.client.imps.create({ name: 'pr-142', project: 'shop' });
  await box.client.imps.expose({ name: 'shop/pr-142', auth: 'none' });

  const result = await runCLIInProcess({
    args: ['set', 'shop/pr-142', '--no-project', '--json'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect({ code: result.code, stderr: result.stderr }).toStrictEqual({
    code: 0,
    stderr:
      'impz: the DNS record for pr-142.imp.example.com is not written yet (Cloudflare GET /zones: 403 Invalid access token); impd tries again every 10 minutes\n',
  });
});

test('#setCommand refuses --project with --no-project before any call', async () => {
  const result = await runCLIInProcess({
    args: ['set', 'pr-142', '--project', 'shop', '--no-project'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result.code).toBe(2);
});

test('#setCommand refuses --project on an impd from before projects, and changes nothing', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  await box.client.imps.create({ name: 'pr-142' });

  const older = startStubImpdRelease(stack, box.sendRequest, { withoutFeatures: ['projects'] });

  const result = await runCLIInProcess({
    args: ['set', 'pr-142', '--project', 'shop'],
    env: { IMP_URL: older.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'pr-142' });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no projects or labels on an imp and would ignore the project and labels; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(read.project).toBeUndefined();
});
