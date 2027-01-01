import { expect, onTestFinished, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import type { SettledClient } from '@impz/testing/stand-in/build-settled-client';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpById } from '../../platform/db/list-imps';
import { updateImpSettings } from '../../platform/db/update-imp-settings';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';

type Calls = Pick<SettledClient, 'imps' | 'checkpoints'>;

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const waits: (() => Promise<unknown>)[] = [];

  // what a test queued runs once, in the first wait between a call's turn and its write
  const runNextWait = async () => {
    await waits.shift()?.();
  };

  const harness = await startTestImpd(stack, {
    boundaries: {
      readDiskSpace: async () => {
        await runNextWait();

        return { usedBytes: 0, availableBytes: 1024 ** 4 };
      },
      stopParts: [
        {
          name: 'orchard',
          hooks: {
            beforeStop: async () => {
              await runNextWait();

              return null;
            },
          },
        },
      ],
    },
  });

  const token = await harness.client.tokens.create({
    name: 'shop',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  return Object.assign(harness, {
    caller: harness.buildClient(token.secret),
    queueWait: (work: () => Promise<unknown>) => {
      waits.push(work);
    },
  });
}

test.each([
  {
    call: 'stop',
    kind: 'imp.stop',
    run: (client: Calls, name: string) => client.imps.stop({ name, force: true }),
  },
  {
    call: 'forced sleep',
    kind: 'vm.forced-sleep',
    run: (client: Calls, name: string) => client.imps.sleep({ name, force: true }),
  },
  {
    call: 'removal',
    kind: 'imp.remove',
    run: (client: Calls, name: string) => client.imps.remove({ name }),
  },
  {
    call: 'grow',
    kind: 'imp.grow',
    run: (client: Calls, name: string) => client.imps.resizeDisk({ name, diskMib: 4096 }),
  },
  {
    call: 'restore',
    kind: 'imp.restore',
    run: (client: Calls, name: string) => client.checkpoints.restore({ name, checkpoint: 'v1' }),
  },
])(
  'it refuses a $call when the imp leaves the caller’s project after the turn, and starts no work',
  async (row) => {
    const ctx = await setupTest();
    const imp = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

    await ctx.caller.checkpoints.create({ name: imp.id, label: 'v1' });

    ctx.queueWait(() => updateImpSettings(ctx.db, imp.id, { ...imp, project: 'yard' }));

    await expect(row.run(ctx.caller, imp.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const after = await readImpById(ctx.db, imp.id);
    const work = await readOperationsOfKind(ctx.db, row.kind);

    expect({
      place: after?.project,
      state: after?.state,
      isVmAlive: ctx.fake.alive.has(getStubPid(ctx.fake, imp)),
      work,
    }).toStrictEqual({ place: 'yard', state: 'running', isVmAlive: true, work: [] });
  },
);
