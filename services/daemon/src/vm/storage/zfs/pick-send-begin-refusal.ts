// A `zfs send` stream opens with one `dmu_replay_record_t` of 312 bytes, as OpenZFS's
// include/sys/zfs_ioctl.h lays it out, in the sender's byte order.
export const SEND_RECORD_BYTES = 312;
const DRR_BEGIN = 0;
const DMU_BACKUP_MAGIC = 0x2_f5_ba_cb_acn;
const DMU_SUBSTREAM = 1n;
const DMU_OST_ZFS = 2;

// Why a stream's begin record is not one full stream of one filesystem, or null when it is. A
// compound stream, which `-R` or `-p` makes, carries a properties package or several streams; an
// incremental stream names a snapshot it builds on.
export function pickSendBeginRefusal(record: Uint8Array): string | null {
  if (record.byteLength < SEND_RECORD_BYTES) {
    return `the stream is shorter than its ${String(SEND_RECORD_BYTES)}-byte begin record`;
  }

  const view = new DataView(record.buffer, record.byteOffset, SEND_RECORD_BYTES);

  const isLittle = view.getBigUint64(8, true) === DMU_BACKUP_MAGIC;

  if (!isLittle && view.getBigUint64(8, false) !== DMU_BACKUP_MAGIC) {
    return 'the stream does not open with the zfs send magic';
  }

  if (view.getUint32(0, isLittle) !== DRR_BEGIN) {
    return 'the stream does not open with a begin record';
  }

  if ((view.getBigUint64(16, isLittle) & 0b11n) !== DMU_SUBSTREAM) {
    return 'the stream is a compound stream, which holds a properties package or several streams';
  }

  if (view.getUint32(4, isLittle) !== 0) {
    return 'the begin record carries a payload, such as a properties package';
  }

  if (view.getUint32(32, isLittle) !== DMU_OST_ZFS) {
    return 'the stream is not of a filesystem';
  }

  if (view.getBigUint64(48, isLittle) !== 0n) {
    return 'the stream is incremental, and a move carries one full stream';
  }

  return null;
}
