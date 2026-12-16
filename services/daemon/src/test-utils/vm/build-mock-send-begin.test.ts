import { expect, test } from 'bun:test';
import { buildMockSendBegin } from './build-mock-send-begin';

test('it builds a 312-byte record that opens with a begin type and the send magic', () => {
  const record = buildMockSendBegin();

  const view = new DataView(record.buffer);

  expect({
    length: record.byteLength,
    type: view.getUint32(0, true),
    magic: view.getBigUint64(8, true),
  }).toStrictEqual({ length: 312, type: 0, magic: 0x2_f5_ba_cb_acn });
});

test('it writes a big-endian record when asked', () => {
  const view = new DataView(buildMockSendBegin({ isBigEndian: true }).buffer);

  expect(view.getBigUint64(8, false)).toBe(0x2_f5_ba_cb_acn);
});
