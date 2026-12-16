import { expect, test } from 'bun:test';
import { buildMockElasticImp } from './build-mock-elastic-imp';

test('it builds a default elastic imp', () => {
  const imp = buildMockElasticImp();

  expect(imp).toStrictEqual({
    id: expect.toBeString(),
    name: expect.toBeString(),
    handle: { vmm: 'firecracker', vmId: expect.toBeString() },
    memoryMib: expect.toBeNumber(),
    maxMemoryMib: imp.memoryMib * 2,
    agentVersion: expect.toBeString(),
  });
});

test('it derives the max from an overridden memory', () => {
  const imp = buildMockElasticImp({ id: 'dev', memoryMib: 512 });

  expect(imp.maxMemoryMib).toBe(1024);
});

test('it applies overrides on top of the defaults', () => {
  const imp = buildMockElasticImp({
    id: 'dev',
    name: 'dev',
    handle: { vmm: 'firecracker', vmId: 'v_one' },
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: undefined,
  });

  expect(imp).toStrictEqual({
    id: 'dev',
    name: 'dev',
    handle: { vmm: 'firecracker', vmId: 'v_one' },
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: undefined,
  });
});
