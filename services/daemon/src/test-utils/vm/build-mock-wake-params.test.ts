import { expect, test } from 'bun:test';
import { WakeParamsSchema } from '../../core/life/load/wake-params';
import { buildMockWakeParams } from './build-mock-wake-params';

test('it builds params that the wake operation parses', () => {
  const params = buildMockWakeParams();

  expect(WakeParamsSchema.parse(params)).toStrictEqual(params);
});

test('it keeps the fields that a test overrides', () => {
  const params = buildMockWakeParams({ impId: 'imp-2', hugePages: '2M' });

  expect(params).toMatchObject({ impId: 'imp-2', hugePages: '2M', vmId: 'v_wake' });
});
