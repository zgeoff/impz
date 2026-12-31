import type * as z from 'zod';
import type { Left } from '../../../core/definition/types';
import type { Refused } from '../../../core/tables/refused';
import type { Tables } from '../../../core/tables/tables';
import type { FilesID, HostFacts, ImpID, Json, Log, Stop, Trx } from '../../../core/tables/types';
import type { Claim } from '../../../core/write-imp/claim';
import type { Imp, WritableImp } from '../../../core/write-imp/imp';
import type { ImpWriter } from '../../../core/write-imp/imp-writer';
import type { Rows } from '../generated-tables';
import type { PeerRead, TrustedIssuer } from '../trust/types';
import type { MoveIndexSchema, PEER_CALLS } from './constants';

export type ReceiveTicket = Rows['own']['receive_tickets'];

export type PeerCallName = keyof typeof PEER_CALLS;

export type PeerAsk<Name extends PeerCallName> = z.output<(typeof PEER_CALLS)[Name]['ask']>;

export type PeerAnswer<Name extends PeerCallName> = z.output<(typeof PEER_CALLS)[Name]['answer']>;

export type MoveIndex = z.output<typeof MoveIndexSchema>;

export type MovedFiles = MoveIndex['files'][number];

export type MovedBlob = MovedFiles['blobs'][number];

export type WantedName = PeerAsk<'check'>['wanted'];

export interface PeerCalls {
  readonly callPeer: <Name extends PeerCallName>(
    peer: TrustedIssuer,
    call: Name,
    ask: PeerAsk<Name>,
    signal: Stop,
  ) => Promise<PeerAnswer<Name> | Refused>;
  readonly readIndex: (
    peer: TrustedIssuer,
    ticket: string,
    signal: Stop,
  ) => Promise<MoveIndex | Refused>;

  // the signed bytes of a blob, from a byte on
  readonly readPeer: (
    peer: TrustedIssuer,
    file: Readonly<{ ticket: string; digest: string; fromByte: number }>,
    signal: Stop,
  ) => Promise<ReadableStream<Uint8Array> | Refused>;
}

type Holder = string & { readonly filesHolder: true };

interface Hold {
  readonly holder: Holder;
}

interface StagePaths {
  readonly disk: string;
}

export interface MoveFiles {
  readonly createFiles: (
    request: Readonly<{
      kind: 'checkpoint' | 'move-disk';
      hold: Hold;
      id: FilesID;
      digest?: string;
      base?: FilesID;
      origin?: ImpID;
      wasPending?: boolean;
      createdAtMs: number;
      roomBytes: number;
    }>,
    write: (paths: StagePaths) => Promise<void>,
  ) => Promise<{ readonly id: FilesID } | Refused>;
  readonly dropFiles: (trx: Trx, hold: Hold) => Promise<void>;
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T | Refused>;
}

export interface ArrivedMemory {
  readonly ticket: string;
  readonly impID: ImpID;
  readonly notes: Json;

  // the digest of the system drive that the guest has open
  readonly systemDrive: string;
  readonly roomBytes: number;
}

// where to write each part of the memory; null for what this host has
export interface MemoryPaths {
  readonly files: { readonly memory: string; readonly state: string } | null;
  readonly systemDrive: string | null;
}

export interface ArrivedImp {
  readonly id: ImpID;
  readonly ticket: string;
  readonly claim: Claim;
  readonly copy: Json;
  readonly disk: { readonly id: FilesID; readonly bytes: number };

  // the notes of its memory when it comes asleep, and null when it comes stopped
  readonly notes: Json | null;

  // more writes for the commit that makes the imp, told what stays behind
  readonly also: (trx: Trx, left: readonly Left[]) => Promise<void>;
}

// What the core does for an imp that arrives
export interface ArrivalHost {
  readonly readImp: (id: ImpID) => Promise<Pick<Imp, 'name'> | null>;
  readonly writeImp: ImpWriter['writeImp'];
  readonly checkName: (wanted: WantedName) => Promise<Refused | null>;
  readonly readHostFacts: () => HostFacts;

  // Stores a guest's memory for an imp that starts asleep, under the hold that keeps the ticket's
  // files. A second call with one ticket writes only what the first one didn't store.
  readonly createMemory: (
    memory: ArrivedMemory,
    write: (paths: MemoryPaths) => Promise<void>,
  ) => Promise<Refused | null>;

  // Removes what a write of the ticket's memory left when a restart cut it. Memory that was stored
  // goes with the hold on it.
  readonly removeCutMemory: (ticket: string) => Promise<void>;

  // Makes the imp under its claim, and never starts it. A second call finds the imp of the first one,
  // and goes on with a create that a restart cut.
  readonly createImp: (arrived: ArrivedImp) => Promise<Refused | null>;

  // null when the imp is gone, whoever removed it
  readonly removeImp: (id: ImpID, token: Claim['token']) => Promise<Refused | null>;

  // takes away each right that the copy lacks, and adds none
  readonly narrowImp: (trx: Trx, imp: WritableImp, rights: Json) => Promise<Refused | null>;
  readonly dropGrants: (trx: Trx, id: ImpID) => Promise<readonly string[]>;
  readonly applyGrants: () => Promise<void>;
}

export interface DiskWriter {
  // Applies the blocks to the disk as they come, and leaves it at the length given. It refuses bytes
  // that aren't blocks.
  readonly writeBlocks: (
    body: AsyncIterable<Uint8Array>,
    disk: string,
    diskBytes: number,
  ) => Promise<Refused | null>;

  // writes the bytes to a new file as they come
  readonly writeFile: (body: AsyncIterable<Uint8Array>, path: string) => Promise<void>;
}

// rejects when the signal aborts
export type Wait = (durationMs: number, signal: Stop) => Promise<void>;

export interface TicketDeps {
  readonly tables: Tables<Rows>;
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
  readonly readTrusted: (issuer: string, trx?: Trx) => Promise<TrustedIssuer | null>;
  readonly readTrustEnd: (issuer: string) => PeerRead;
  readonly nowMs: () => number;
  readonly log: Log;
}

export interface ReceiverDeps extends TicketDeps {
  readonly imps: ArrivalHost;
  readonly files: MoveFiles;
  readonly disks: DiskWriter;
  readonly peers: PeerCalls;
  readonly buildClaim: (key: string, imp: Readonly<Pick<Imp, 'name' | 'project'>>) => Claim;
  readonly buildToken: (key: string) => Claim['token'];
  readonly buildHolder: (ticket: string) => Holder;
  readonly takesMoves: boolean;
  readonly wait: Wait;

  // aborts when impd stops
  readonly stopping: Stop;

  // goes on with the ticket now
  readonly trigger: (ticket: string) => void;
}

// What one step of a ticket leaves to do: go on at once, or nothing until somebody asks
export type StepResult = 'again' | 'rest';
