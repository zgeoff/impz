import { expect, test } from 'bun:test';
import type { Fallback } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { explainImp } from './explain-imp';

test('#explainImp keeps the fallback as the API sends it', () => {
  const fallback: Fallback = {
    reason: { code: 'none' },
    atMs: 1_767_323_045_000,
    isMemoryKept: false,
  };

  const imp = buildMockImp({ name: 'web', state: 'running', coldBootReason: 'x', fallback });

  expect(explainImp(imp)).toStrictEqual({
    name: 'web',
    state: 'running',
    boot: { when: 'last', cause: 'cold', reason: 'x' },
    fallback,
  });
});
