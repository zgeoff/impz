import { expect, test } from 'bun:test';
import type { Fallback } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { explainImp } from './explain-imp';

test('#explainImp keeps the last boot’s fallback as the API sends it', () => {
  const fallback: Fallback = {
    reason: { code: 'none' },
    atMs: 1_767_323_045_000,
    isMemoryKept: false,
  };

  const imp = buildMockImp({ name: 'web', state: 'running' });

  expect(explainImp(imp, { cause: 'cold', reason: 'x', fallback })).toStrictEqual({
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold', reason: 'x' },
    fallback,
  });
});

test('#explainImp adds why a sleeping imp’s next wake is cold, beside its last boot', () => {
  const imp = buildMockImp({
    name: 'web',
    state: 'sleeping',
    coldBootReason: 'kernel changed',
  });

  expect(explainImp(imp, { cause: 'restored' })).toStrictEqual({
    name: 'web',
    state: 'sleeping',
    lastBoot: { cause: 'restored' },
    nextBootReason: 'kernel changed',
  });
});

test('#explainImp leaves out a running imp’s cold boot reason as a next boot', () => {
  const imp = buildMockImp({
    name: 'web',
    state: 'running',
    coldBootReason: 'kernel changed',
  });

  expect(explainImp(imp, { cause: 'unknown' })).toStrictEqual({
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'unknown' },
  });
});
