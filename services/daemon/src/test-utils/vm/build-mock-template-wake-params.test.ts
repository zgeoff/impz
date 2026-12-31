import { expect, test } from 'bun:test';
import { WakeParamsSchema } from '../../core/life/load/wake-params';
import { buildMockTemplateWakeParams } from './build-mock-template-wake-params';

test('it builds params that the wake operation parses', () => {
  const params = buildMockTemplateWakeParams();

  expect(WakeParamsSchema.parse(params)).toStrictEqual(params);
});

test('it keeps the fields that a test overrides', () => {
  const params = buildMockTemplateWakeParams({ impId: 'imp-2', hugePages: '2M' });

  expect(params).toMatchObject({ impId: 'imp-2', hugePages: '2M', template: expect.any(Object) });
});
