import { expect, test } from 'bun:test';
import { requireHistoryWithin } from './require-history-within';

test.each([
  {
    case: 'no history where none is expected',
    expected: null,
    described: [{ config: { kind: 'move-disk', parentDigest: null }, layers: [{ size: 10 }] }],
  },
  {
    case: 'no history where zero layers are expected',
    expected: { layers: 0, maxBytes: 0 },
    described: [{ config: { kind: 'move-disk', parentDigest: null }, layers: [{ size: 10 }] }],
  },
  {
    case: 'a history of the expected layers whose lengths sum to the bytes allowed',
    expected: { layers: 2, maxBytes: 30 },
    described: [
      { config: { kind: 'move-disk', parentDigest: null }, layers: [{ size: 1000 }] },
      {
        config: { kind: 'checkpoint-history', parentDigest: null },
        layers: [{ size: 10 }, { size: 20 }],
      },
    ],
  },
])('it takes $case', (row) => {
  expect(() => {
    requireHistoryWithin('move/t', row.expected, row.described);
  }).not.toThrow();
});

test.each([
  {
    case: 'a history where none is expected',
    expected: null,
    described: [
      { config: { kind: 'checkpoint-history', parentDigest: null }, layers: [{ size: 10 }] },
    ],
    message: /carries 1 checkpoint histories, and the fetch expects none/u,
  },
  {
    case: 'no history where layers are expected',
    expected: { layers: 1, maxBytes: 10 },
    described: [{ config: { kind: 'move-disk', parentDigest: null }, layers: [{ size: 10 }] }],
    message: /carries 0 checkpoint histories, and the fetch expects one/u,
  },
  {
    case: 'two histories',
    expected: { layers: 1, maxBytes: 10 },
    described: [
      { config: { kind: 'checkpoint-history', parentDigest: null }, layers: [{ size: 1 }] },
      { config: { kind: 'checkpoint-history', parentDigest: null }, layers: [{ size: 1 }] },
    ],
    message: /carries 2 checkpoint histories/u,
  },
  {
    case: 'a history with fewer layers than expected',
    expected: { layers: 3, maxBytes: 100 },
    described: [
      {
        config: { kind: 'checkpoint-history', parentDigest: null },
        layers: [{ size: 1 }, { size: 1 }],
      },
    ],
    message: /carries 2 checkpoints, and the fetch expects 3/u,
  },
  {
    case: 'a history whose lengths sum past the bytes allowed',
    expected: { layers: 2, maxBytes: 29 },
    described: [
      {
        config: { kind: 'checkpoint-history', parentDigest: null },
        layers: [{ size: 10 }, { size: 20 }],
      },
    ],
    message: /declares 30 bytes of checkpoints, over the 29/u,
  },
  {
    case: 'a history that names a parent',
    expected: { layers: 1, maxBytes: 10 },
    described: [
      { config: { kind: 'checkpoint-history', parentDigest: 'sha256:aa' }, layers: [{ size: 1 }] },
    ],
    message: /names a parent, and a history has none/u,
  },
])('it refuses $case', (row) => {
  expect(() => {
    requireHistoryWithin('move/t', row.expected, row.described);
  }).toThrow(row.message);
});
