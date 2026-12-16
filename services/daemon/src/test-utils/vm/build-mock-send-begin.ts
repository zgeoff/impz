interface SendBegin {
  readonly recordType: number;
  readonly payloadBytes: number;
  readonly magic: bigint;

  // the low two bits are the header type: 1 a substream, 2 a compound stream
  readonly versionInfo: bigint;
  readonly objsetType: number;
  readonly toGuid: bigint;
  readonly fromGuid: bigint;
  readonly isBigEndian: boolean;
}

// The 312-byte begin record of a `zfs send` stream, by OpenZFS's dmu_replay_record_t: one full
// stream of a filesystem unless the overrides say otherwise.
export function buildMockSendBegin(overrides: Readonly<Partial<SendBegin>> = {}): Uint8Array {
  const begin: SendBegin = {
    recordType: 0,
    payloadBytes: 0,
    magic: 0x2_f5_ba_cb_acn,
    versionInfo: 1n,
    objsetType: 2,
    toGuid: 0x12_34_56_78n,
    fromGuid: 0n,
    isBigEndian: false,
    ...overrides,
  };

  const record = new Uint8Array(312);
  const view = new DataView(record.buffer);

  const isLittle = !begin.isBigEndian;

  view.setUint32(0, begin.recordType, isLittle);
  view.setUint32(4, begin.payloadBytes, isLittle);
  view.setBigUint64(8, begin.magic, isLittle);
  view.setBigUint64(16, begin.versionInfo, isLittle);
  view.setUint32(32, begin.objsetType, isLittle);
  view.setBigUint64(40, begin.toGuid, isLittle);
  view.setBigUint64(48, begin.fromGuid, isLittle);

  return record;
}
