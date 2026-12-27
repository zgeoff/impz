import type { MoveHeader } from '../../features/moves/move-header';
import { encodeSnapshotMeta } from '../../vm/sleep/snapshot-meta';

// The header as JSON: the snapshot's meta holds protobuf records that JSON cannot carry as they are
export function encodeMoveHeader(header: Readonly<MoveHeader>): unknown {
  if (header.warm === null) {
    return header;
  }

  return { ...header, warm: { ...header.warm, meta: encodeSnapshotMeta(header.warm.meta) } };
}
