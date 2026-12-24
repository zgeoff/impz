// The small types that every part uses.
export type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

declare const trxBrand: unique symbol;

// The one open database transaction. It runs no SQL: rows go through a part's own tables. In the
// code it wraps Kysely's transaction, which only the core can unwrap.
export interface Trx {
  readonly [trxBrand]: true;
}

// a wait that gets one ends when it is aborted
export type Stop = AbortSignal;

// a stream in both directions, such as a connection into a guest
export interface Bytes {
  readonly close: () => void;
}

export interface Log {
  readonly info: WriteLog;
  readonly warn: WriteLog;
  readonly error: WriteLog;
}

type WriteLog = (message: string, fields?: Readonly<Record<string, Json>>) => void;

export type ImpID = string & { readonly impID: true };

export type FilesID = string & { readonly filesID: true };

// Host facts decide whether saved memory can wake on a host: versions, CPU, kernel, storage, network.
export type HostFacts = Readonly<Record<string, Json>>;

export interface SlotLease {
  readonly leaseID: string;
  readonly impID: ImpID;
  readonly slot: number;
  readonly address: string;
  readonly address6: string | null;

  // the address at which the guest reaches this host
  readonly gateway: string;
}
