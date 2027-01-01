import { expect, test } from 'bun:test';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { createBaseViews } from './create-base-views';
import type { BaseViewDeps } from './types';

function setupTest(overrides: Partial<BaseViewDeps> = {}) {
  return createBaseViews({
    now: () => 500_000,
    findPort: (slot) => 20_000 + slot,
    formatLocalURL: (label) => `http://${label}.imp.localhost:8080`,
    readDiskUsage: () => {},
    countProxyUses: () => 0,
    readShares: () => Promise.resolve({ values: [], missing: [] }),
    ...overrides,
  });
}

test('it shows each field that the stored imp holds', async () => {
  const views = setupTest();

  const shown = await views.readViews([
    {
      ...buildMockCoreImp({
        id: 'imp-web',
        name: 'web',
        project: 'shop',
        owner: { iss: 'https://login.example', sub: 'ada' },
        labels: { tier: 'front' },
        imageName: 'node',
        state: 'sleeping',
        error: null,
        vcpus: 2,
        memoryMib: 512,
        maxMemoryMib: 2048,
        cpuLimit: 1.5,
        cpuWeight: 50,
        diskBytes: 1024 ** 3 + 1,
        httpPort: 3000,
        slot: 7,
        isBackedUp: false,
        createdAtMs: 100_000,
        lastActiveAtMs: 200_000,
        lastRequestAtMs: 190_000,
        sleptAtMs: 300_000,
        awakeUntilMs: 500_001,
        wakes: 3,
        awakeMs: 45_000,
      }),
      kind: 'user',
      ip: '10.66.0.30',
      sleepVMID: 'v_1',
    },
  ]);

  expect(shown).toStrictEqual([
    {
      id: 'imp-web',
      name: 'web',
      project: 'shop',
      owner: { iss: 'https://login.example', sub: 'ada' },
      labels: { tier: 'front' },
      image: 'node',
      state: 'sleeping',
      kind: 'user',
      vcpus: 2,
      memoryMib: 512,
      maxMemoryMib: 2048,
      cpu: { limit: 1.5, weight: 50 },
      diskMib: 1025,
      ip: '10.66.0.30',
      slot: 7,
      port: 20_007,
      httpPort: 3000,
      url: 'http://web--shop.imp.localhost:8080',
      backup: false,
      createdAt: new Date(100_000),
      lastActiveAt: new Date(200_000),
      lastRequestAt: new Date(190_000),
      sleptAt: new Date(300_000),
      holdUntil: new Date(500_001),
      resources: { wakeCount: 3, awakeMs: 45_000 },
    },
  ]);
});

test('it shows now as the last request of an imp whose proxied request opens during the read', async () => {
  const open: string[] = [];

  const views = setupTest({
    countProxyUses: (impID) => open.filter((id) => id === impID).length,
    readShares: () => {
      open.push('imp-web');

      return Promise.resolve({ values: [], missing: [] });
    },
  });

  const [shown] = await views.readViews([
    {
      ...buildMockCoreImp({ id: 'imp-web', lastRequestAtMs: 100_000 }),
      kind: 'user',
      ip: '10.66.0.30',
      sleepVMID: null,
    },
  ]);

  expect(shown?.lastRequestAt).toStrictEqual(new Date(500_000));
});

test('it leaves out a hold that has ended', async () => {
  const views = setupTest();

  const [shown] = await views.readViews([
    {
      ...buildMockCoreImp({ awakeUntilMs: 500_000 }),
      kind: 'user',
      ip: '10.66.0.30',
      sleepVMID: null,
    },
  ]);

  expect(shown).not.toHaveProperty('holdUntil');
});

test('it gives each imp its own measured fields, and names the shares that are late', async () => {
  const views = setupTest({
    readShares: () =>
      Promise.resolve({ values: [[{ ramMib: 300 }, { ramMib: 40 }]], missing: ['boot'] }),
  });

  const shown = await views.readViews([
    { ...buildMockCoreImp(), kind: 'user', ip: '10.66.0.30', sleepVMID: null },
    { ...buildMockCoreImp(), kind: 'user', ip: '10.66.0.34', sleepVMID: null },
  ]);

  expect(shown.map((imp) => ({ ramMib: imp.ramMib, missing: imp.missing }))).toStrictEqual([
    { ramMib: 300, missing: ['boot'] },
    { ramMib: 40, missing: ['boot'] },
  ]);
});
