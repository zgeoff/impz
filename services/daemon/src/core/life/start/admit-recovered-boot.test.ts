import { expect, test } from 'bun:test';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedImp } from '../../../test-utils/platform/seed-imp';
import type { AdmissionRequest } from '../../../vm/imps-contract/memory-admission';
import { BootParamsSchema } from '../../../vm/runtime/boot-params';
import type { StartTarget } from '../hooks/types';
import { admitRecoveredBoot } from './admit-recovered-boot';

async function setupTest() {
  const database = await createTestDatabase();
  const imp = await seedImp({ db: database.db }, buildMockNewImp({ name: 'ash' }));

  const calls: string[] = [];

  return {
    imp,
    calls,
    params: BootParamsSchema.parse({
      vmId: 'v_boot',
      impId: imp.id,
      slot: imp.slot,
      cpu: { limit: null, weight: 100 },
      memoryMib: 256,
      jailUid: null,
      readOnlyFiles: [],
      purpose: 'boot',
      arch: 'x86_64',
      kernelPath: '/kernel',
      systemDrivePath: '/system',
      hostname: 'ash',
      vcpus: 1,
      maxMemoryMib: 256,
      hugePages: null,
      dns: [],
      isIdentityReset: false,
    }),
    deps: {
      db: database.db,
      config: { bootReservePercent: 50 },
      probeUffdDevice: () => false,
      admission: {
        admit: (request: Readonly<AdmissionRequest>) => {
          calls.push(`admit ${request.vmId}`);

          return Promise.resolve();
        },
      },
      requireStart: (target: StartTarget) => {
        calls.push(`ask ${target.name}`);

        return Promise.resolve();
      },
    },
  };
}

test('it asks the parts again once the boot holds its memory', async () => {
  const ctx = await setupTest();

  await admitRecoveredBoot(ctx.deps, ctx.params, new AbortController().signal);

  expect(ctx.calls).toStrictEqual(['admit v_boot', 'ask ash']);
});

test('it fails a boot that a part refuses after the restart', async () => {
  const ctx = await setupTest();

  const admitted = admitRecoveredBoot(
    { ...ctx.deps, requireStart: () => Promise.reject(new Error('no traffic')) },
    ctx.params,
    new AbortController().signal,
  );

  await expect(admitted).rejects.toThrow('no traffic');
});

test('it admits nothing for an imp that is gone', async () => {
  const ctx = await setupTest();

  const admitted = admitRecoveredBoot(
    ctx.deps,
    { ...ctx.params, impId: 'imp-gone' },
    new AbortController().signal,
  );

  await expect(admitted).rejects.toThrow('imp imp-gone is gone');

  expect(ctx.calls).toStrictEqual([]);
});
