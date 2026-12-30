import { expect, test } from 'bun:test';
import { buildMockHostProbe } from './build-mock-host-probe';

test('it builds the probe of a host that can take the imp', () => {
  const probe: unknown = buildMockHostProbe();

  expect(probe).toStrictEqual({
    fit: {
      fits: true,
      reasons: [],
      sleepsOthers: false,
      freeMemoryMib: expect.any(Number),
      freeDiskBytes: expect.any(Number),
    },
    imps: [],
    mayExpose: true,
  });
});

test('it applies overrides on top of the defaults', () => {
  const probe: unknown = buildMockHostProbe({
    fit: { freeMemoryMib: 512 },
    imps: ['dev'],
    mayExpose: false,
  });

  expect(probe).toStrictEqual({
    fit: {
      fits: true,
      reasons: [],
      sleepsOthers: false,
      freeMemoryMib: 512,
      freeDiskBytes: expect.any(Number),
    },
    imps: ['dev'],
    mayExpose: false,
  });
});
