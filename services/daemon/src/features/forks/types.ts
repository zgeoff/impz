import type { EgressPolicy, GuestArch, ImpState, PrincipalId } from '@impz/api';
import type { Call, PartCaller } from '../../api/types';
import type { ImpCopy, Left } from '../../core/definition/types';
import type { Begun } from '../../core/events/types';
import type { Files, Hold } from '../../core/files/types';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, ImpID, Trx } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';

interface CopiedPolicy extends EgressPolicy {
  readonly networks: readonly string[];
}

// the source as the fork copies it
export interface SourceCopy {
  readonly copy: ImpCopy<'twin'> & { readonly parts: { readonly 'network-policy': CopiedPolicy } };
  readonly image: { readonly artifactID: string | null; readonly arch: GuestArch };
}

// the link that the guest has in its memory, which each imp that wakes with it needs
interface GuestLink {
  readonly ip: string;
  readonly gateway: string;
  readonly mac: string;
  readonly gatewayMac: string;
  readonly ip6: string | null;
  readonly gateway6: string | null;
}

// the saved files that the fork is made from
interface ForkFiles {
  readonly diskFiles: { readonly id: string; readonly diskBytes: number };

  // the memory that goes with the disk, for a fork that starts asleep
  readonly memoryFiles?: { readonly id: string; readonly link: GuestLink };
}

// a fork of the source, all but its files
export interface ForkInput {
  readonly source: SourceCopy;
  readonly given: {
    readonly name: string;
    readonly owner: PrincipalId | null;
    readonly project: string | null;
    readonly labels: Readonly<Record<string, string>>;
  };
  readonly caller: PartCaller['principal'];
}

export type FilledForkInput = ForkInput & ForkFiles;

interface CaptureRequest {
  readonly id: FilesID;
  readonly hold: Hold;
  readonly hasMemory: boolean;
}

// the source in its turn
interface HeldSource {
  readonly state: ImpState;

  // Reads what the fork copies. It refuses while an address of a service changes, and keeps each one
  // as it is until the turn ends.
  readonly exportCopy: () => Promise<SourceCopy | Refused>;

  // Copies the disk to files under that ID, and wakes a sleeping imp for it. With its memory, it
  // refuses before the pause when no other imp could wake with that memory.
  readonly capture: (request: CaptureRequest) => Promise<ForkFiles>;
}

export type Caller = Pick<Call, 'impID' | 'imp' | 'by' | 'caller' | 'recordImp'>;

interface CreateRequest {
  readonly input: FilledForkInput;

  // the call as its caller made it, which the operation of the create keeps
  readonly asked: Readonly<Record<string, unknown>>;
  readonly source: Pick<Imp, 'id' | 'name'>;

  // decides first in the transaction that makes the fork; a refusal means that there is no fork
  readonly checkSource: (trx: Trx) => Promise<Refused | null>;

  // takes the fork last in that transaction
  readonly recordFork: Call['recordImp'];
}

export interface CreatedFork {
  readonly id: ImpID;

  // what stayed with the source
  readonly left: readonly Left[];
}

interface FoundCheckpoint {
  readonly id: string;
  readonly diskBytes: number;
  readonly storageKey: string;
}

export interface ForkDeps {
  // Runs work that a caller asked for, and answers with the first operation that it stores: the
  // create of the fork. Nothing that the work does apart counts.
  readonly begin: <T>(
    startedBy: PartCaller['principal']['id'],
    work: () => Promise<T | Refused>,
  ) => Promise<Begun<T> | Refused>;
  readonly runApart: <T>(work: () => T) => T;

  // Waits for the source's turn, and then checks the caller again. It refuses a claimed imp. The
  // reference is how the caller names the source, for the words of a refusal.
  readonly withSource: <T>(
    call: Caller & { readonly reference: string },
    work: (held: HeldSource) => Promise<T | Refused>,
  ) => Promise<T | Refused>;

  // Checks the caller and reads what the fork copies, without a turn. It refuses a claimed imp.
  readonly readSource: (call: Caller) => Promise<SourceCopy | Refused>;
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
  readonly writeImp: ImpWriter['writeImp'];
  readonly transact: <T>(work: (trx: Trx) => Promise<T | Refused>) => Promise<T | Refused>;

  // the principal that owns an imp that the caller makes; null for a caller that can own none
  readonly toOwner: (principal: PartCaller['principal']) => PrincipalId | null;

  // reads a checkpoint of the imp by its ID or its label
  readonly readCheckpoint: (
    impID: ImpID,
    ref: string,
    trx?: Trx,
  ) => Promise<FoundCheckpoint | undefined>;
  readonly readDiskState: (storageKey: string) => Promise<'present' | 'missing' | 'unreadable'>;
  readonly files: Pick<Files, 'dropFiles'>;

  // Keeps a capture until the fork holds it. Every fork uses it, so drop one capture by its ID.
  readonly hold: Hold;

  // refuses a fork that no create could make now, before the source is copied
  readonly checkCreatable: (input: ForkInput) => Promise<Refused | null>;

  // creates the fork and copies the grants in one transaction, and waits until the fork is ready
  readonly createImp: (request: CreateRequest) => Promise<CreatedFork | Refused>;
  readonly hasMemoryForks: boolean;
}
