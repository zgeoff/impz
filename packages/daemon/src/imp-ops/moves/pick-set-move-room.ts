import type { StorageBackendKind } from '../../vm/vm-config';

export interface SetMoveRoom {
  // what the open asks of the host: the fetch's room and the creation's room together
  readonly totalBytes: number;
  readonly fetchBytes: number;
  readonly createBytes: number;
}

// The room a move over a set holds, by the bytes of data its disk holds. The fetch stages the
// disk's data. On xfs the imp's disk then takes the same again, as a stream move's copy does; on
// zfs the disk is a clone of the staged one, as a stream move's received dataset is its disk.
export function pickSetMoveRoom(kind: StorageBackendKind, dataBytes: number): SetMoveRoom {
  const createBytes = kind === 'zfs' ? 0 : dataBytes;

  return { totalBytes: dataBytes + createBytes, fetchBytes: dataBytes, createBytes };
}
