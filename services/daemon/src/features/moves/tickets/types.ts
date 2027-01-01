import type * as z from 'zod';
import type { Left } from '../../../core/definition/types';
import type { Refused } from '../../../core/tables/refused';
import type { Tables } from '../../../core/tables/tables';
import type { FilesID, HostFacts, ImpID, Json, Log, Stop, Trx } from '../../../core/tables/types';
import type { Check } from '../../../core/write-imp/ask';
import type { Claim } from '../../../core/write-imp/claim';
import type { Imp, WritableImp } from '../../../core/write-imp/imp';
import type { ImpWriter } from '../../../core/write-imp/imp-writer';
import type { Rows } from '../generated-tables';
import type { PeerRead, TrustedIssuer } from '../trust/types';
import type { MoveIndexSchema, PEER_CALLS } from './constants';

export type SendTicket = Rows['own']['send_tickets'];

export type ReceiveTicket = Rows['own']['receive_tickets'];

export type MoveTicket =
  | { readonly side: 'source'; readonly row: SendTicket }
  | { readonly side: 'target'; readonly row: ReceiveTicket };

// Decides whether a caller may give a move up, inside the transaction that does it
export type CheckAbort = (trx: Trx) => Promise<Refused | null>;

export type PeerCallName = keyof typeof PEER_CALLS;

export type PeerAsk<Name extends PeerCallName> = z.output<(typeof PEER_CALLS)[Name]['ask']>;

export type PeerAnswer<Name extends PeerCallName> = z.output<(typeof PEER_CALLS)[Name]['answer']>;

export type MoveIndex = z.output<typeof MoveIndexSchema>;

export type MovedFiles = MoveIndex['files'][number];

export type MovedBlob = MovedFiles['blobs'][number];

export type WantedName = PeerAsk<'check'>['wanted'];

// A call whose signature a trusted key made, which nothing else has checked yet
export interface SignedCall {
  readonly issuer: string;

  // the public half of the key that signed it
  readonly keyX: string;
  readonly nonce: string;

  // when the call says it was signed
  readonly createdAtMs: number;
}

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

interface MoveFiles {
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

  // refuses a copy that this host can't read, before any file comes
  readonly checkCopy: (copy: Json) => Refused | null;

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

// The memory of a sleeping imp that a move sends, as a hold of its ticket keeps it
export interface DepartedMemory {
  // what it was saved with, which only the core of the other host reads
  readonly notes: Json;
  readonly memoryBytes: number;
  readonly paths: {
    readonly memory: string;
    readonly state: string;
    readonly systemDrive: string;
  };
}

// An imp that leaves, whose turn the move holds
export interface DepartingImp {
  readonly state: Imp['state'];

  // why the target can't wake its memory, with every reason
  readonly checkMemory: (target: HostFacts) => Promise<Refused | null>;

  // what no move brings, such as its leases
  readonly listLeft: () => Promise<readonly Left[]>;

  // Checks the caller and takes the imp. A refusal of any part of its copy refuses the claim.
  readonly claim: (trx: Trx, claim: Claim) => Promise<WritableImp | Refused>;

  // keeps the memory under the holder until the ticket lets it go
  readonly holdMemory: (trx: Trx, holder: Holder) => Promise<Refused | null>;

  // `asked` leaves an imp running that somebody holds with a lease
  readonly halt: (how: 'asked' | 'forced', token: Claim['token']) => Promise<Refused | null>;

  // copies the disk as it is, and never wakes the imp
  readonly captureDisk: (id: FilesID, holder: Holder) => Promise<Refused | null>;
}

export interface ExportedImp {
  // the files of its checkpoints, oldest first
  readonly files: readonly FilesID[];
  readonly toJson: () => Json;
}

// What the core does for an imp that leaves
export interface DepartureHost {
  // what the target is asked about before anything changes here
  readonly readDeparture: (id: ImpID) => Promise<PeerAsk<'check'> | Refused>;
  readonly withImp: <T>(
    id: ImpID,
    by: Check,
    work: (imp: DepartingImp) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
  readonly writeImp: ImpWriter['writeImp'];

  // the whole imp with what it holds now
  readonly exportImp: (
    trx: Trx,
    id: ImpID,
    left: readonly Left[],
  ) => Promise<ExportedImp | Refused>;

  // what an exported copy asks of the host that takes it
  readonly parseWanted: (copy: Json) => WantedName | Refused;
  readonly readMemory: (holder: Holder) => Promise<DepartedMemory | null>;

  // null when the imp is gone, whoever removed it
  readonly removeImp: (id: ImpID, token: Claim['token']) => Promise<Refused | null>;

  // frees the names that the target gives the imp next
  readonly beforeHandover: (id: ImpID) => Promise<void>;
  readonly appendEvent: (
    trx: Trx,
    id: ImpID,
    event: 'MoveStarted' | 'MoveAborted',
  ) => Promise<void>;
  readonly arch: string;
}

export interface DiskReader {
  // the blocks in which a disk differs from another, or from an empty one; the same bytes each time
  readonly readBlocks: (base: string | null, path: string) => AsyncIterable<Uint8Array>;
  readonly readFile: (path: string) => AsyncIterable<Uint8Array>;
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

// What both sides of a move use
interface SideDeps extends TicketDeps {
  readonly peers: PeerCalls;
  readonly buildClaim: (key: string, imp: Readonly<Pick<Imp, 'name' | 'project'>>) => Claim;
  readonly buildToken: (key: string) => Claim['token'];
  readonly buildHolder: (ticket: string) => Holder;
  readonly takesMoves: boolean;

  // aborts when impd stops
  readonly stopping: Stop;

  // goes on with the ticket now
  readonly trigger: (ticket: string) => void;
}

export interface ReceiverDeps extends SideDeps {
  readonly imps: ArrivalHost;
  readonly files: MoveFiles;
  readonly disks: DiskWriter;
  readonly wait: Wait;
}

export interface SavedFiles {
  readonly id: FilesID;
  readonly kind: string;
  readonly origin: ImpID | null;
  readonly wasPending: boolean;
  readonly diskBytes: number;
  readonly createdAtMs: number;
  readonly digest: string | null;
}

interface OpenedFiles {
  readonly paths: ReadonlyMap<FilesID, StagePaths>;
  readonly close: () => Promise<void>;
}

interface OfferedFiles extends Pick<MoveFiles, 'dropFiles'> {
  readonly listFiles: (filter: Readonly<{ id: FilesID }>) => Promise<readonly SavedFiles[]>;
  readonly holdFiles: (trx: Trx, id: FilesID, hold: Hold) => Promise<Refused | null>;
  readonly openFiles: (ids: readonly FilesID[]) => Promise<OpenedFiles>;
  readonly sealFiles: (ids: readonly FilesID[], signal: Stop) => Promise<readonly SavedFiles[]>;
}

export interface SenderDeps extends SideDeps {
  readonly departures: DepartureHost;
  readonly files: OfferedFiles;
  readonly disks: DiskReader;
}

// What one step of a ticket leaves to do: go on at once, or nothing until somebody asks
export type StepResult = 'again' | 'rest';
