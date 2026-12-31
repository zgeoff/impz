import { expect, test } from 'bun:test';
import { buildMockWakeParams } from '../../../test-utils/vm/build-mock-wake-params';
import { WakeParamsSchema } from './wake-params';

test('#WakeParamsSchema reads a wake that an older impd stored with its socket flag', () => {
  const params = buildMockWakeParams();

  expect(WakeParamsSchema.parse({ ...params, isVsockOverridden: true })).toStrictEqual(params);
});
