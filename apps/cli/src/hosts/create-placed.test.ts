import { expect, mock, onTestFinished, test } from 'bun:test';
import { ORPCError } from '@impz/client';
import { buildStubImpdError } from '@impz/client/test-utils/build-stub-impd-error';
import { createImage } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import invariant from 'tiny-invariant';
import { RefusedError } from '../cli/refused-error';
import { createImpClient } from '../config/create-imp-client';
import { buildMockHostProbe } from '../test-utils/build-mock-host-probe';
import { buildRanking, createPlaced, readHostProbe } from './create-placed';
import type { PlaceRequest } from './create-placed';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return { stack };
}

test('#buildRanking ranks the host with the most free RAM first, a tie in name order', () => {
  const ram = {
    ramUsedMib: 0,
    ramReservedMib: 0,
    ramSleepingMib: 0,
    ramPrioritySleepingMib: 0,
    ramPriorityKeptMib: 0,
  };

  const ranking = buildRanking(
    [
      {
        host: 'a',
        value: buildMockHostProbe({
          info: { ...ram, ramBudgetMib: 8192, ramUsedMib: 4096 },
        }),
      },
      {
        host: 'b',
        value: buildMockHostProbe({
          info: { ...ram, ramBudgetMib: 16_384, ramReservedMib: 1024 },
        }),
      },
      {
        host: 'c',
        value: buildMockHostProbe({ info: { ...ram, ramBudgetMib: 8192 } }),
      },
      {
        host: 'd',
        value: buildMockHostProbe({ info: { ...ram, ramBudgetMib: 8192 } }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking).toStrictEqual({
    ranked: [
      { host: 'b', freeMib: 15_360 },
      { host: 'c', freeMib: 8192 },
      { host: 'd', freeMib: 8192 },
      { host: 'a', freeMib: 4096 },
    ],
    dropped: [],
  });
});

test('#buildRanking ranks a host below another when the RAM it keeps for priority imps leaves less free', () => {
  const ram = {
    ramUsedMib: 1000,
    ramReservedMib: 500,
    ramSleepingMib: 0,
    ramPrioritySleepingMib: 0,
  };

  const ranking = buildRanking(
    [
      {
        host: 'kept',
        value: buildMockHostProbe({
          info: { ...ram, ramBudgetMib: 16_384, ramPriorityKeptMib: 12_288 },
        }),
      },
      {
        host: 'open',
        value: buildMockHostProbe({
          info: { ...ram, ramBudgetMib: 8192, ramPriorityKeptMib: 0 },
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.ranked).toStrictEqual([
    { host: 'open', freeMib: 6692 },
    { host: 'kept', freeMib: 2596 },
  ]);
});

test('#buildRanking counts no sleepers for a host from before ramSleepingMib', () => {
  const ranking = buildRanking(
    [
      {
        host: 'older',
        value: buildMockHostProbe({
          info: {
            ramBudgetMib: 8192,
            ramUsedMib: 1000,
            ramReservedMib: 500,
            ramPriorityKeptMib: 0,
          },
          withoutInfo: ['ramSleepingMib', 'ramPrioritySleepingMib'],
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.ranked).toStrictEqual([{ host: 'older', freeMib: 6692 }]);
});

test('#buildRanking ranks a host from before ramPriorityKeptMib by its other RAM numbers', () => {
  const ram = {
    ramBudgetMib: 8192,
    ramUsedMib: 0,
    ramReservedMib: 0,
    ramSleepingMib: 0,
    ramPrioritySleepingMib: 0,
  };

  const ranking = buildRanking(
    [
      {
        host: 'current',
        value: buildMockHostProbe({ info: { ...ram, ramPriorityKeptMib: 2048 } }),
      },
      {
        host: 'older',
        value: buildMockHostProbe({ info: ram, withoutInfo: ['ramPriorityKeptMib'] }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.ranked).toStrictEqual([
    { host: 'older', freeMib: 8192 },
    { host: 'current', freeMib: 6144 },
  ]);
});

test('#buildRanking ranks a host below another when its sleepers take more RAM', () => {
  const ranking = buildRanking(
    [
      {
        host: 'sleepy',
        value: buildMockHostProbe({
          info: {
            ramBudgetMib: 8192,
            ramUsedMib: 1000,
            ramReservedMib: 500,
            ramSleepingMib: 4096,
            ramPrioritySleepingMib: 0,
            ramPriorityKeptMib: 0,
          },
        }),
      },
      {
        host: 'busy',
        value: buildMockHostProbe({
          info: {
            ramBudgetMib: 8192,
            ramUsedMib: 4096,
            ramReservedMib: 0,
            ramSleepingMib: 0,
            ramPrioritySleepingMib: 0,
            ramPriorityKeptMib: 0,
          },
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.ranked).toStrictEqual([
    { host: 'busy', freeMib: 4096 },
    { host: 'sleepy', freeMib: 2596 },
  ]);
});

test.each([
  { keptMib: 4096, sleepingMib: 2048, prioritySleepingMib: 2048, freeMib: 4096 },
  { keptMib: 1024, sleepingMib: 4096, prioritySleepingMib: 3072, freeMib: 4096 },
])('#buildRanking counts a sleeping priority imp once beside $keptMib MiB of kept RAM', (row) => {
  const ranking = buildRanking(
    [
      {
        host: 'kept',
        value: buildMockHostProbe({
          info: {
            ramBudgetMib: 8192,
            ramUsedMib: 0,
            ramReservedMib: 0,
            ramSleepingMib: row.sleepingMib,
            ramPrioritySleepingMib: row.prioritySleepingMib,
            ramPriorityKeptMib: row.keptMib,
          },
        }),
      },
      {
        host: 'open',
        value: buildMockHostProbe({
          info: {
            ramBudgetMib: 8192,
            ramUsedMib: 5120,
            ramReservedMib: 0,
            ramSleepingMib: 0,
            ramPrioritySleepingMib: 0,
            ramPriorityKeptMib: 0,
          },
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.ranked).toStrictEqual([
    { host: 'kept', freeMib: row.freeMib },
    { host: 'open', freeMib: 3072 },
  ]);
});

test('#buildRanking counts every sleeper and the kept RAM for a host from before ramPrioritySleepingMib', () => {
  const ranking = buildRanking(
    [
      {
        host: 'older',
        value: buildMockHostProbe({
          info: {
            ramBudgetMib: 8192,
            ramUsedMib: 0,
            ramReservedMib: 0,
            ramSleepingMib: 2048,
            ramPriorityKeptMib: 4096,
          },
          withoutInfo: ['ramPrioritySleepingMib'],
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.ranked).toStrictEqual([{ host: 'older', freeMib: 2048 }]);
});

test('#buildRanking drops a host that did not answer, with its error', () => {
  const ranking = buildRanking(
    [
      { host: 'laptop', error: 'no answer in 5 s' },
      { host: 'box', value: buildMockHostProbe() },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  const received: unknown = ranking;

  expect(received).toStrictEqual({
    ranked: [{ host: 'box', freeMib: expect.any(Number) }],
    dropped: [{ host: 'laptop', reason: 'no answer in 5 s' }],
  });
});

test('#buildRanking drops a host without the image asked for', () => {
  const ranking = buildRanking(
    [
      { host: 'has', value: buildMockHostProbe({ images: ['myapp'] }) },
      { host: 'lacks', value: buildMockHostProbe({ images: ['base'] }) },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: 'myapp',
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([{ host: 'lacks', reason: 'it has no image myapp' }]);
});

test('#buildRanking drops a host without its own default image when none is asked', () => {
  const ranking = buildRanking(
    [
      {
        host: 'has',
        value: buildMockHostProbe({
          info: { defaults: { image: 'base' } },
          images: ['myapp'],
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([{ host: 'has', reason: 'it has no image base' }]);
});

test('#buildRanking drops a host with no default image when none is asked', () => {
  const ranking = buildRanking(
    [
      {
        host: 'none',
        value: buildMockHostProbe({
          info: { defaults: { image: null } },
          images: ['myapp'],
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'none', reason: 'it has no default image; name one with --image' },
  ]);
});

test('#buildRanking keeps a small host whose budget fits its default memory', () => {
  const ranking = buildRanking(
    [
      {
        host: 'small',
        value: buildMockHostProbe({
          info: { ramBudgetMib: 1024, defaults: { memoryMib: 512 } },
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toBeEmpty();
});

test('#buildRanking drops a host whose budget is below the memory asked', () => {
  const ranking = buildRanking(
    [
      {
        host: 'small',
        value: buildMockHostProbe({
          info: { ramBudgetMib: 1024, defaults: { memoryMib: 512 } },
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: 2048,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'small', reason: 'its RAM budget of 1024 MiB is below 2048 MiB' },
  ]);
});

test('#buildRanking drops a host whose budget is below its own default memory', () => {
  const ranking = buildRanking(
    [
      {
        host: 'tight',
        value: buildMockHostProbe({
          info: { ramBudgetMib: 1024, defaults: { memoryMib: 2048 } },
        }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'tight', reason: 'its RAM budget of 1024 MiB is below 2048 MiB' },
  ]);
});

test.each([['open'], [null]] as const)(
  '#buildRanking keeps a host that cannot enforce egress for the %p policy',
  (policyMode) => {
    const ranking = buildRanking(
      [
        {
          host: 'open',
          value: buildMockHostProbe({
            info: { egress: { isEnforced: false } },
          }),
        },
      ],
      {
        name: 'dev',
        project: null,
        labels: {},
        image: null,
        memoryMib: null,
        cpuLimit: null,
        policyMode,
        networks: [],
        needsWholeHost: false,
      },
    );

    expect(ranking.dropped).toBeEmpty();
  },
);

test('#buildRanking drops a host that cannot enforce a box policy', () => {
  const ranking = buildRanking(
    [
      {
        host: 'open',
        value: buildMockHostProbe({ info: { egress: { isEnforced: false } } }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: 'box',
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'open', reason: 'it cannot enforce a box egress policy' },
  ]);
});

test('#buildRanking drops a host that predates the public policy', () => {
  const older = buildMockHostProbe({ info: { version: '0.12.0' }, withoutInfo: ['features'] });

  const ranking = buildRanking([{ host: 'older', value: older }], {
    name: 'dev',
    project: null,
    labels: {},
    image: null,
    memoryMib: null,
    cpuLimit: null,
    policyMode: 'public',
    networks: [],
    needsWholeHost: false,
  });

  expect(ranking.dropped).toStrictEqual([
    { host: 'older', reason: 'impd 0.12.0 predates the public egress policy' },
  ]);
});

test('#buildRanking drops a host that cannot enforce a public policy', () => {
  const ranking = buildRanking(
    [
      {
        host: 'unenforced',
        value: buildMockHostProbe({ info: { egress: { isEnforced: false } } }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: 'public',
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'unenforced', reason: 'it cannot enforce a public egress policy' },
  ]);
});

test('#buildRanking keeps a current host for a public policy', () => {
  const ranking = buildRanking([{ host: 'current', value: buildMockHostProbe() }], {
    name: 'dev',
    project: null,
    labels: {},
    image: null,
    memoryMib: null,
    cpuLimit: null,
    policyMode: 'public',
    networks: [],
    needsWholeHost: false,
  });

  expect(ranking.dropped).toBeEmpty();
});

test('#buildRanking drops a host with low storage', () => {
  const ranking = buildRanking(
    [
      {
        host: 'low',
        value: buildMockHostProbe({ info: { storage: { isLow: true } } }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([{ host: 'low', reason: 'its storage is low' }]);
});

test('#buildRanking drops a host with fewer cores than the CPU limit', () => {
  const ranking = buildRanking(
    [
      {
        host: 'small',
        value: buildMockHostProbe({ info: { cpu: { hostCpus: 4 } } }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: 6,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'small', reason: 'it has 4 cores, fewer than the CPU limit' },
  ]);
});

test('#buildRanking drops a host without each network asked for, naming the missing ones', () => {
  const ranking = buildRanking(
    [
      { host: 'netted', value: buildMockHostProbe({ networks: ['lab'] }) },
      { host: 'bare', value: buildMockHostProbe() },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: ['lab', 'ci'],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'netted', reason: 'it has no network ci' },
    { host: 'bare', reason: 'it has no network lab, ci' },
  ]);
});

test('#buildRanking drops a host whose token has read scope', () => {
  const ranking = buildRanking(
    [
      {
        host: 'read',
        value: buildMockHostProbe({ identity: { scope: 'read' } }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'read', reason: 'its token has read scope, not manage' },
  ]);
});

test("#buildRanking drops a host whose token may not touch the imp's name", () => {
  const ranking = buildRanking(
    [
      {
        host: 'limited',
        value: buildMockHostProbe({ identity: { imps: ['ci-*'] } }),
      },
    ],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'limited', reason: 'its token may not touch dev (ci-*)' },
  ]);
});

test("#buildRanking keeps a host whose token patterns match the imp's name", () => {
  const ranking = buildRanking(
    [
      {
        host: 'limited',
        value: buildMockHostProbe({ identity: { imps: ['ci-*'] } }),
      },
    ],
    {
      name: 'ci-1',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  const ranked: unknown = ranking.ranked;

  expect(ranked).toStrictEqual([{ host: 'limited', freeMib: expect.any(Number) }]);
});

test('#buildRanking keeps a host whose dev-* manage grant covers the imp named dev-x', () => {
  const ranking = buildRanking(
    [
      {
        host: 'granted',
        value: buildMockHostProbe({
          identity: {
            scope: 'read',
            imps: ['ci-*'],
            grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
          },
        }),
      },
    ],
    {
      name: 'dev-x',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  const ranked: unknown = ranking.ranked;

  expect(ranked).toStrictEqual([{ host: 'granted', freeMib: expect.any(Number) }]);
});

test('#buildRanking drops a host whose dev-* manage grant does not cover prod-x', () => {
  const ranking = buildRanking(
    [
      {
        host: 'granted',
        value: buildMockHostProbe({
          identity: { grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] },
        }),
      },
    ],
    {
      name: 'prod-x',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'granted', reason: 'its token may not touch prod-x' },
  ]);
});

test('#buildRanking drops a host whose grants reach manage only on some imps for --public', () => {
  const ranking = buildRanking(
    [
      {
        host: 'granted',
        value: buildMockHostProbe({
          identity: {
            grants: [
              { scope: 'read', on: 'all' },
              { scope: 'manage', on: { names: ['dev-*'] } },
            ],
          },
        }),
      },
    ],
    {
      name: 'dev-x',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: true,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    {
      host: 'granted',
      reason: 'its token is limited to some imps, which --public and --net need it not to be',
    },
  ]);
});

test('#buildRanking keeps a host whose manage grant covers every imp for --public', () => {
  const ranking = buildRanking(
    [
      {
        host: 'granted',
        value: buildMockHostProbe({ identity: { grants: [{ scope: 'manage', on: 'all' }] } }),
      },
    ],
    {
      name: null,
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: true,
    },
  );

  const ranked: unknown = ranking.ranked;

  expect(ranked).toStrictEqual([{ host: 'granted', freeMib: expect.any(Number) }]);
});

test('#buildRanking drops a host whose grants stop below manage', () => {
  const ranking = buildRanking(
    [
      {
        host: 'granted',
        value: buildMockHostProbe({
          identity: { scope: 'exec', grants: [{ scope: 'exec', on: 'all' }] },
        }),
      },
    ],
    {
      name: 'dev-x',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'granted', reason: 'its token has exec scope, not manage' },
  ]);
});

test('#buildRanking drops a host whose limited token cannot create an unnamed imp', () => {
  const ranking = buildRanking(
    [
      {
        host: 'limited',
        value: buildMockHostProbe({ identity: { imps: ['ci-*'] } }),
      },
    ],
    {
      name: null,
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'limited', reason: 'its token is limited to some imps, so the imp needs a name' },
  ]);
});

test('#buildRanking drops a host whose limited token cannot take --public or --net', () => {
  const ranking = buildRanking(
    [
      {
        host: 'limited',
        value: buildMockHostProbe({ identity: { imps: ['ci-*'] } }),
      },
    ],
    {
      name: 'ci-1',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: true,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    {
      host: 'limited',
      reason: 'its token is limited to some imps, which --public and --net need it not to be',
    },
  ]);
});

test('#buildRanking drops an impd from before placement', () => {
  const old = buildMockHostProbe({ info: { version: '0.12.0' }, withoutInfo: ['defaults'] });

  const ranking = buildRanking([{ host: 'old', value: old }], {
    name: 'dev',
    project: null,
    labels: {},
    image: null,
    memoryMib: null,
    cpuLimit: null,
    policyMode: null,
    networks: [],
    needsWholeHost: false,
  });

  expect(ranking.dropped).toStrictEqual([
    { host: 'old', reason: 'impd 0.12.0 is too old to place on; upgrade it or use --host' },
  ]);
});

test('#buildRanking rejects a name another host has already', () => {
  const answers = [
    { host: 'a', value: buildMockHostProbe() },
    { host: 'b', value: buildMockHostProbe({ imps: ['dev'] }) },
  ];

  expect(() =>
    buildRanking(answers, {
      name: 'dev',
      project: null,
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    }),
  ).toThrowWithMessage(RefusedError, 'dev exists on b already; pick another name');
});

test('#buildRanking drops the host that holds the requested host label under another reference, and keeps the next host', () => {
  const ram = {
    ramUsedMib: 0,
    ramReservedMib: 0,
    ramSleepingMib: 0,
    ramPrioritySleepingMib: 0,
    ramPriorityKeptMib: 0,
  };

  const ranking = buildRanking(
    [
      {
        host: 'big',
        value: buildMockHostProbe({
          imps: ['pr-142--shop'],
          info: { ...ram, ramBudgetMib: 16_384 },
        }),
      },
      { host: 'small', value: buildMockHostProbe({ info: { ...ram, ramBudgetMib: 8192 } }) },
    ],
    {
      name: 'pr-142',
      project: 'shop',
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking).toStrictEqual({
    ranked: [{ host: 'small', freeMib: 8192 }],
    dropped: [{ host: 'big', reason: 'imp pr-142--shop already holds the host name pr-142--shop' }],
  });
});

test('#buildRanking leaves a generated name to impd though a host has an imp of that name', () => {
  const ranking = buildRanking([{ host: 'b', value: buildMockHostProbe({ imps: ['dev'] }) }], {
    name: null,
    project: null,
    labels: {},
    image: null,
    memoryMib: null,
    cpuLimit: null,
    policyMode: null,
    networks: [],
    needsWholeHost: false,
  });

  const ranked: unknown = ranking.ranked;

  expect(ranked).toStrictEqual([{ host: 'b', freeMib: expect.any(Number) }]);
});

test('#createPlaced moves on to the next host after a RAM refusal, with one create per host', async () => {
  const answers: Record<string, () => Promise<string>> = {
    alpha: () =>
      Promise.reject(
        buildStubImpdError('RAM_BUDGET_EXCEEDED', {
          message: 'Not enough RAM budget, even after sleeping idle imps',
        }),
      ),
    beta: () => Promise.resolve('imp on beta'),
    gamma: () => Promise.resolve('imp on gamma'),
  };

  const create = mock(
    (host: string) => answers[host]?.() ?? Promise.reject(new Error(`no answer for ${host}`)),
  );

  const placed = await createPlaced(
    [
      { host: 'alpha', freeMib: 3 },
      { host: 'beta', freeMib: 2 },
      { host: 'gamma', freeMib: 1 },
    ],
    create,
    () => {},
  );

  expect(placed).toStrictEqual({ host: 'beta', value: 'imp on beta' });
  expect(create.mock.calls).toStrictEqual([['alpha'], ['beta']]);
});

test('#createPlaced reports each RAM refusal with its host', async () => {
  const onRefusal = mock<(host: string, message: string) => void>();

  await createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    (host) =>
      host === 'a'
        ? Promise.reject(
            buildStubImpdError('RAM_BUDGET_EXCEEDED', {
              message: 'Not enough RAM budget, even after sleeping idle imps',
            }),
          )
        : Promise.resolve(`imp on ${host}`),
    onRefusal,
  );

  expect(onRefusal).toHaveBeenCalledExactlyOnceWith(
    'a',
    'Not enough RAM budget, even after sleeping idle imps',
  );
});

test('#createPlaced ends placement on a timeout, with no second create', async () => {
  const failure = new Error('no answer in 5 s');

  const create = mock<(host: string) => Promise<string>>(() => Promise.reject(failure));

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toBe(failure);

  expect(create.mock.calls).toStrictEqual([['a']]);
});

test('#createPlaced ends placement on a missing image, with no second create', async () => {
  const failure = new ORPCError('NOT_FOUND', { message: 'no image myapp' });

  const create = mock<(host: string) => Promise<string>>(() => Promise.reject(failure));

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toBe(failure);

  expect(create.mock.calls).toStrictEqual([['a']]);
});

test('#createPlaced ends placement on a refusal other than RAM, with no second create', async () => {
  const failure = new ORPCError('FORBIDDEN', { message: 'not allowed' });

  const create = mock<(host: string) => Promise<string>>(() => Promise.reject(failure));

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toBe(failure);

  expect(create.mock.calls).toStrictEqual([['a']]);
});

test('#createPlaced rejects when every host refuses for RAM', async () => {
  const create = mock<(host: string) => Promise<string>>(() =>
    Promise.reject(
      buildStubImpdError('RAM_BUDGET_EXCEEDED', {
        message: 'Not enough RAM budget, even after sleeping idle imps',
      }),
    ),
  );

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toThrowWithMessage(
    RefusedError,
    'every host that could take the imp turned it away for RAM',
  );

  expect(create.mock.calls).toStrictEqual([['a'], ['b'], ['c']]);
});

test('#createPlaced rejects an empty ranking without a create', async () => {
  const create = mock<(host: string) => Promise<string>>(() => Promise.resolve('imp'));
  const placed = createPlaced([], create, () => {});

  await expect(placed).rejects.toThrowWithMessage(
    RefusedError,
    'every host that could take the imp turned it away for RAM',
  );

  expect(create).not.toHaveBeenCalled();
});

test('#readHostProbe lists the names and the aliases of the images of a host', async () => {
  const ctx = setupTest();

  const harness = await startTestImpd(ctx.stack);

  await createImage(harness.db, {
    name: 'base-1',
    ref: 'imp/base:1',
    digest: 'sha256:1',
    sizeBytes: 1,
  });

  await harness.client.images.alias({ alias: 'agent', image: 'base-1' });

  const client = createImpClient({ url: harness.url, token: TEST_TOKEN });

  const probe = await readHostProbe(client, new AbortController().signal, {
    name: null,
    project: null,
    labels: {},
    image: 'agent',
    memoryMib: null,
    cpuLimit: null,
    policyMode: null,
    networks: [],
    needsWholeHost: false,
  });

  expect(probe).toStrictEqual({
    info: expect.toBeObject(),
    identity: expect.toBeObject(),
    images: ['base-1', 'agent'],
    imps: [],
    networks: [],
  });
});

test('#createPlaced creates on the host whose RAM no sleeping imp takes, over the first in name order', async () => {
  const ctx = setupTest();
  const env = { IMP_RAM_BUDGET_MIB: '8192' };
  const frozenClockMs = Date.UTC(2026, 9, 2);

  const drowsy = await startTestImpd(ctx.stack, { env, frozenClockMs });
  const empty = await startTestImpd(ctx.stack, { env, frozenClockMs });

  const drowsyClient = createImpClient({ url: drowsy.url, token: TEST_TOKEN });
  const emptyClient = createImpClient({ url: empty.url, token: TEST_TOKEN });

  await drowsy.createTestImage('base');
  await empty.createTestImage('base');

  await createReadyImp(drowsyClient, { name: 'idle', memoryMib: 1024 });

  await drowsyClient.imps.sleep({ name: 'idle' });

  const request: PlaceRequest = {
    name: 'dev',
    project: null,
    labels: {},
    image: 'base',
    memoryMib: 512,
    cpuLimit: null,
    policyMode: null,
    networks: [],
    needsWholeHost: false,
  };

  const signal = new AbortController().signal;

  const ranking = buildRanking(
    [
      { host: 'a', value: await readHostProbe(drowsyClient, signal, request) },
      { host: 'b', value: await readHostProbe(emptyClient, signal, request) },
    ],
    request,
  );

  const clients = new Map([
    ['a', drowsyClient],
    ['b', emptyClient],
  ]);

  const placed = await createPlaced(
    ranking.ranked,
    async (host) => {
      const client = clients.get(host);

      invariant(client);

      const imp = await createReadyImp(client, { name: 'dev', memoryMib: 512 });

      return imp.name;
    },
    () => {},
  );

  expect({ ranking, placed }).toStrictEqual({
    ranking: {
      ranked: [
        { host: 'b', freeMib: 8192 },
        { host: 'a', freeMib: 7168 },
      ],
      dropped: [],
    },
    placed: { host: 'b', value: 'dev' },
  });
});

test('#buildRanking keeps a host that holds an alias of the image asked for', () => {
  const ranking = buildRanking(
    [{ host: 'has', value: buildMockHostProbe({ images: ['base-1', 'agent'] }) }],
    {
      name: 'dev',
      project: null,
      labels: {},
      image: 'agent',
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([]);
});

test('#buildRanking keeps a host that holds the bare name when the name in the project is free', () => {
  const ranking = buildRanking([{ host: 'box', value: buildMockHostProbe({ imps: ['web'] }) }], {
    name: 'web',
    project: 'shop',
    labels: {},
    image: null,
    memoryMib: null,
    cpuLimit: null,
    policyMode: null,
    networks: [],
    needsWholeHost: false,
  });

  const ranked: unknown = ranking.ranked;

  expect(ranked).toStrictEqual([{ host: 'box', freeMib: expect.any(Number) }]);
});

test('#buildRanking refuses a name that a host holds in the project already', () => {
  expect(() =>
    buildRanking([{ host: 'box', value: buildMockHostProbe({ imps: ['shop/web'] }) }], {
      name: 'web',
      project: 'shop',
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    }),
  ).toThrowWithMessage(RefusedError, 'shop/web exists on box already; pick another name');
});

test.each([
  {
    title: 'a project grant covers the project',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    project: 'shop',
    labels: {},
    isRanked: true,
  },
  {
    title: 'a label grant covers the labels',
    grants: [{ scope: 'manage', on: { projects: ['shop'], labels: { tier: 'web' } } }],
    project: 'shop',
    labels: { tier: 'web' },
    isRanked: true,
  },
  {
    title: 'a name grant with no project does not reach the project',
    grants: [{ scope: 'manage', on: { names: ['web'] } }],
    project: 'shop',
    labels: {},
    isRanked: false,
  },
  {
    title: 'a label grant does not cover other labels',
    grants: [{ scope: 'manage', on: { projects: ['shop'], labels: { tier: 'web' } } }],
    project: 'shop',
    labels: { tier: 'db' },
    isRanked: false,
  },
] as const)('#buildRanking ranks a host: $isRanked, when $title', (row) => {
  const ranking = buildRanking(
    [{ host: 'box', value: buildMockHostProbe({ identity: { grants: row.grants } }) }],
    {
      name: 'web',
      project: row.project,
      labels: row.labels,
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.ranked.length > 0).toBe(row.isRanked);
});

test('#buildRanking names the project and name in the reason a grant does not reach the imp', () => {
  const ranking = buildRanking(
    [
      {
        host: 'box',
        value: buildMockHostProbe({
          identity: { grants: [{ scope: 'manage', on: { names: ['web'] } }] },
        }),
      },
    ],
    {
      name: 'web',
      project: 'shop',
      labels: {},
      image: null,
      memoryMib: null,
      cpuLimit: null,
      policyMode: null,
      networks: [],
      needsWholeHost: false,
    },
  );

  expect(ranking.dropped).toStrictEqual([
    { host: 'box', reason: 'its token may not touch shop/web' },
  ]);
});

test.each([
  { project: 'shop', labels: {} },
  { project: null, labels: { tier: 'web' } },
])(
  '#buildRanking drops a host that predates projects for project $project and labels $labels',
  (row) => {
    const ranking = buildRanking(
      [{ host: 'old', value: buildMockHostProbe({ info: { features: { projects: false } } }) }],
      {
        name: 'web',
        project: row.project,
        labels: row.labels,
        image: null,
        memoryMib: null,
        cpuLimit: null,
        policyMode: null,
        networks: [],
        needsWholeHost: false,
      },
    );

    expect(ranking.dropped).toStrictEqual([
      {
        host: 'old',
        reason: expect.stringContaining('predates projects and labels'),
      },
    ]);
  },
);
