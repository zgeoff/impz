import { expect, test } from 'bun:test';
import { updateEnv } from '@zgeoff/testing';
import { instance } from './instance';
import { findImpRow, parseImages, parseImp, parseSystemInfo, tryImp } from './run-imp';

test('#parseImp reads an imp as impz prints it, with its dates as ISO strings', () => {
  const stdout = JSON.stringify({
    id: 'imp_01hzy3k8',
    name: 'web',
    image: 'base',
    state: 'sleeping',
    vcpus: 2,
    memoryMib: 1024,
    slot: 3,
    ip: '10.100.0.13',
    port: 22_003,
    url: 'http://web.imp.localhost:8080',
    lastActiveAt: '2026-10-01T09:00:00.000Z',
    sleptAt: '2026-10-01T09:05:00.000Z',
    diskUsage: {
      exclusiveBytes: 4096,
      sharedBytes: 8192,
      measuredAt: '2026-10-01T09:04:00.000Z',
      isPartial: false,
      isUpperBound: false,
    },
    resources: { wakeCount: 4, awakeMs: 90_000, sample: { cpuThrottledMs: 12 } },
    createdAt: '2026-09-30T08:00:00.000Z',
  });

  expect(parseImp(stdout)).toStrictEqual({
    id: 'imp_01hzy3k8',
    name: 'web',
    image: 'base',
    state: 'sleeping',
    vcpus: 2,
    memoryMib: 1024,
    slot: 3,
    ip: '10.100.0.13',
    port: 22_003,
    url: 'http://web.imp.localhost:8080',
    lastActiveAt: '2026-10-01T09:00:00.000Z',
    sleptAt: '2026-10-01T09:05:00.000Z',
    diskUsage: {
      exclusiveBytes: 4096,
      sharedBytes: 8192,
      measuredAt: new Date('2026-10-01T09:04:00.000Z'),
      isPartial: false,
      isUpperBound: false,
    },
    resources: { wakeCount: 4, awakeMs: 90_000, sample: { cpuThrottledMs: 12 } },
  });
});

test('#parseImp refuses an address that is not IPv4, naming the ip field', () => {
  const stdout = JSON.stringify({
    id: 'imp_01hzy3k8',
    name: 'web',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    slot: 3,
    ip: 'not-an-address',
    port: 22_003,
    url: 'http://web.imp.localhost:8080',
    lastActiveAt: '2026-10-01T09:00:00.000Z',
  });

  expect(() => parseImp(stdout)).toThrow(
    expect.objectContaining({ issues: [expect.objectContaining({ path: ['ip'] })] }),
  );
});

test('#parseSystemInfo reads the system info as impz get prints it', () => {
  const stdout = JSON.stringify({
    version: '0.42.0',
    ramBudgetMib: 4096,
    ramUsedMib: 1536,
    ramReservedMib: 512,
    awakeCount: 2,
    impCount: 5,
    storage: {
      backend: 'zfs',
      usedBytes: 1_000_000,
      availableBytes: 9_000_000,
      reserveBytes: 500_000,
      pendingBytes: 0,
      isLow: false,
      impDiskBytes: 2_000_000,
    },
    tailscale: { enabled: false, state: null, hostname: null, ip: null, names: null },
  });

  expect(parseSystemInfo(stdout)).toStrictEqual({
    ramBudgetMib: 4096,
    ramUsedMib: 1536,
    ramReservedMib: 512,
    awakeCount: 2,
    impCount: 5,
    storage: {
      backend: 'zfs',
      usedBytes: 1_000_000,
      availableBytes: 9_000_000,
      reserveBytes: 500_000,
      pendingBytes: 0,
      isLow: false,
      impDiskBytes: 2_000_000,
    },
    tailscale: { enabled: false, state: null, hostname: null, ip: null, names: null },
  });
});

test('#parseSystemInfo refuses a negative RAM budget, naming the ramBudgetMib field', () => {
  const stdout = JSON.stringify({
    ramBudgetMib: -1,
    ramUsedMib: 1536,
    ramReservedMib: 512,
    awakeCount: 2,
    impCount: 5,
    storage: {
      backend: 'zfs',
      usedBytes: 1_000_000,
      availableBytes: 9_000_000,
      reserveBytes: 500_000,
      pendingBytes: 0,
      isLow: false,
      impDiskBytes: 2_000_000,
    },
    tailscale: { enabled: false, state: null, hostname: null, ip: null, names: null },
  });

  expect(() => parseSystemInfo(stdout)).toThrow(
    expect.objectContaining({ issues: [expect.objectContaining({ path: ['ramBudgetMib'] })] }),
  );
});

test('#parseImages reads the images as impz images list prints them', () => {
  const stdout = JSON.stringify([
    {
      id: 'img_1',
      name: 'imp-builder',
      ref: 'registry.example.test/builder@sha256:0000000000000000000000000000000000000000000000000000000000000001',
      digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000001',
      source: 'oci',
      createdAt: '2026-01-02T03:04:05.000Z',
      sizeBytes: 4096,
      pinned: false,
    },
  ]);

  expect(parseImages(stdout)).toStrictEqual([
    {
      name: 'imp-builder',
      ref: 'registry.example.test/builder@sha256:0000000000000000000000000000000000000000000000000000000000000001',
      digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000001',
      source: 'oci',
    },
  ]);
});

test('#parseImages refuses an image whose source impd does not know, naming the source field', () => {
  const stdout = JSON.stringify([
    {
      id: 'img_1',
      name: 'imp-builder',
      ref: 'registry.example.test/builder@sha256:0000000000000000000000000000000000000000000000000000000000000001',
      digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000001',
      source: 'docker',
      createdAt: '2026-01-02T03:04:05.000Z',
      sizeBytes: 4096,
      pinned: false,
    },
  ]);

  expect(() => parseImages(stdout)).toThrow(
    expect.objectContaining({ issues: [expect.objectContaining({ path: [0, 'source'] })] }),
  );
});

function setupTest() {
  return {
    readRow: (name: string, project?: string) =>
      parseImp(
        JSON.stringify({
          id: 'imp_01hzy3k8',
          name,
          ...(project !== undefined && { project }),
          image: 'base',
          state: 'running',
          vcpus: 2,
          memoryMib: 1024,
          slot: 3,
          ip: '10.100.0.13',
          port: 22_003,
          url: 'http://web.imp.localhost:8080',
          lastActiveAt: '2026-10-01T09:00:00.000Z',
          resources: { wakeCount: 0, awakeMs: 0 },
          createdAt: '2026-09-30T08:00:00.000Z',
        }),
      ),
  };
}

test('#findImpRow finds an imp of a project by its project/name ref', () => {
  const ctx = setupTest();
  const rows = [ctx.readRow('web'), ctx.readRow('web-1', 'mvs')];

  expect(findImpRow(rows, 'mvs/web-1')?.project).toBe('mvs');
});

test('#findImpRow finds no imp of a project by its bare name', () => {
  const ctx = setupTest();

  expect(findImpRow([ctx.readRow('web-1', 'mvs')], 'web-1')).toBeUndefined();
});

test('#findImpRow finds no imp of another project by the ref of a project', () => {
  const ctx = setupTest();

  expect(findImpRow([ctx.readRow('web-1', 'other')], 'mvs/web-1')).toBeUndefined();
});

test.each([
  ['command', ['water', 'fern', '--human'], 'impz water fern --human: impz: unknown command water'],
  ['command, as JSON', ['water', 'fern'], 'unknown command water'],
  ['flag', ['sleep', 'fern', '--deep', '--human'], 'unknown flag --deep for sleep'],
])('#tryImp throws when the CLI has no such %s', async (_case, args, message) => {
  const target = { ...instance, apiUrl: 'http://127.0.0.1:1', token: 'garden-token' };

  await expect(tryImp(args, { target })).rejects.toThrow(message);
});

test('#tryImp gives back a failure of a command the CLI has, from the target and not from a saved host', async () => {
  updateEnv('IMP_HOST', 'greenhouse');

  const target = { ...instance, apiUrl: 'http://127.0.0.1:1', token: 'garden-token' };

  const result = await tryImp(['sleep', 'fern', '--human'], { target });

  expect(result).toStrictEqual({
    exitCode: 3,
    stdout: '',
    stderr: expect.toInclude('ECONNREFUSED'),
  });
});
