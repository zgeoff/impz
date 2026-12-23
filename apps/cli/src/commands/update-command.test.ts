import { expect, onTestFinished, test } from 'bun:test';
import { createStubCloudflareApi, startStubImpdRelease } from '@impz/daemon/test-utils';
import { buildStubCpuCgroups } from '@impz/daemon/test-utils/vm/build-stub-cpu-cgroups';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return {
    stack,
    startBox: async (env: Readonly<Record<string, string>> = {}) => {
      const cpu = buildStubCpuCgroups();

      const box = await startImpdHost(stack, { env, cgroups: cpu.cgroups });

      return { ...box, cpuStats: cpu.cpuStats };
    },
  };
}

test('#updateCommand refuses an update with no change before any call', async () => {
  const result = await runCLIInProcess({
    args: ['update', 'box'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"usage","message":"impz update needs --cpu-limit, --cpu-weight, --cpus, --disk, --http-port, --project, --no-project or --label"}}\n',
    code: 2,
  });
});

test('#updateCommand points the imp’s URL at the port of --http-port', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'pr-142' });

  const result = await runCLIInProcess({
    args: ['update', 'pr-142', '--http-port', '3000', '--human'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'pr-142' });

  expect(result.code).toBe(0);
  expect(read.httpPort).toBe(3000);
});

test('#updateCommand takes an imp out of its project for --no-project', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'pr-142', project: 'shop' });

  const result = await runCLIInProcess({
    args: ['update', 'shop/pr-142', '--no-project'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'pr-142' });

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ id: read.id, name: 'pr-142' });
  expect(read.project).toBeUndefined();
});

test('#updateCommand moves an imp to a project and replaces its labels', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'pr-142', labels: { tier: 'web' } });

  const result = await runCLIInProcess({
    args: [
      'update',
      'pr-142',
      '--project',
      'shop',
      '--label',
      'env=dev',
      '--label',
      'team=a',
      '--human',
    ],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'shop/pr-142' });

  expect(result.code).toBe(0);
  expect(read.labels).toStrictEqual({ env: 'dev', team: 'a' });
});

test('#updateCommand warns, and exits 0, when the public record of a moved imp is not written yet', async () => {
  const ctx = setupTest();
  const cloudflare = createStubCloudflareApi({ tokens: ['another-token'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  // the DNS provider refuses impd's token; a closed ACME port keeps the certificate order on the host
  const box = await ctx.startBox({
    IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
    IMP_DOMAIN: 'imp.example.com',
    IMP_DNS_PROVIDER: 'cloudflare',
    IMP_DNS_API_TOKEN: 'refused-token',
    IMP_PUBLIC_IP: '203.0.113.7',
  });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'pr-142', project: 'shop' });

  await box.client.imps.expose({ name: 'shop/pr-142', auth: 'none' });

  const result = await runCLIInProcess({
    args: ['update', 'shop/pr-142', '--no-project'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect({ code: result.code, stderr: result.stderr }).toStrictEqual({
    code: 0,
    stderr:
      'impz: the DNS record for pr-142.imp.example.com is not written yet (Cloudflare GET /zones: 403 Invalid access token); impd tries again every 10 minutes\n',
  });
});

test('#updateCommand refuses --project with --no-project before any call', async () => {
  const result = await runCLIInProcess({
    args: ['update', 'pr-142', '--project', 'shop', '--no-project', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result.code).toBe(2);
});

test('#updateCommand refuses --project on an impd from before projects, and changes nothing', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'pr-142' });

  const older = startStubImpdRelease(ctx.stack, box.sendRequest, { withoutFeatures: ['projects'] });

  const result = await runCLIInProcess({
    args: ['update', 'pr-142', '--project', 'shop', '--human'],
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

test('#updateCommand grows the disk for --disk alone and prints the imp as JSON', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'pr-142' });

  const result = await runCLIInProcess({
    args: ['update', 'pr-142', '--disk', '8g'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'pr-142' });

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ id: read.id, diskMib: 8192 });
  expect(read.diskMib).toBe(8192);
});

test('#updateCommand prints the imp line for --disk with --human', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'pr-142' });

  const result = await runCLIInProcess({
    args: ['update', 'pr-142', '--disk', '8g', '--human'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: expect.stringContaining('pr-142'),
    stderr: '',
    code: 0,
  });
});

test('#updateCommand refuses --disk with another change before any call', async () => {
  const result = await runCLIInProcess({
    args: ['update', 'pr-142', '--disk', '8g', '--cpus', '2'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"usage","message":"--disk goes with no other change; run impz update once for each"}}\n',
    code: 2,
  });
});
