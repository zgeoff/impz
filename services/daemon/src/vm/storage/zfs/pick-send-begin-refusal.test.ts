import { expect, test } from 'bun:test';
import { buildMockSendBegin } from '../../../test-utils/vm/build-mock-send-begin';
import { pickSendBeginRefusal } from './pick-send-begin-refusal';

test.each([
  ['a full stream of a filesystem', {}],
  ['a full stream from a big-endian sender', { isBigEndian: true }],
  ['a full stream with feature flags', { versionInfo: (0x40_00n << 2n) | 1n }],
])('it passes %s', (_label, overrides) => {
  expect(pickSendBeginRefusal(buildMockSendBegin(overrides))).toBeNull();
});

test.each([
  ['a compound stream', { versionInfo: 2n }, /compound stream/v],
  ['a properties package', { payloadBytes: 512 }, /carries a payload/v],
  ['an incremental stream', { fromGuid: 7n }, /incremental/v],
  ['a volume', { objsetType: 3 }, /not of a filesystem/v],
  ['another record first', { recordType: 5 }, /begin record/v],
  ['no send magic', { magic: 0x12_34n }, /magic/v],
])('it refuses %s', (_label, overrides, refusal) => {
  expect(pickSendBeginRefusal(buildMockSendBegin(overrides))).toMatch(refusal);
});

test('it refuses a stream shorter than its begin record', () => {
  expect(pickSendBeginRefusal(new Uint8Array(100))).toMatch(/shorter than its 312-byte/v);
});
