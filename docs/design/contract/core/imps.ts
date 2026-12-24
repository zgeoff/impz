import type { Also, Ask, Check } from './ask';
import type { Claim, ClaimToken } from './claim';
import type { CopyPath, Given } from './field-rules';
import type { MemoryNotes } from './files';
import type { Held, OpenGuest } from './held';
import type { Definition, Imp, ImpChange, Owner, WritableImp } from './imp';
import type { ImpCopy } from './imp-copy';
import type { Left, PartValue } from './part';
import type { Refused } from './refused';
import type { FilesID, HostFacts, ImpID, Json, SlotLease, Trx } from './types';

interface FromNothing {
  readonly given: Given<'new'>;
  readonly parts: readonly PartValue[];
}

interface FromFork {
  readonly copy: ImpCopy<'fork'>;
  readonly given: Given<'fork'>;
}

interface FromMove {
  readonly copy: ImpCopy<'move'>;
  readonly given?: never;
}

interface FromBackup {
  readonly copy: ImpCopy<'backup'>;
  readonly given: Given<'backup'>;
}

export type NewImpSource = FromNothing | FromFork | FromMove | FromBackup;

export interface NewImp {
  // a create that may be repeated is a RetriedImp
  readonly retry?: never;
  readonly from: NewImpSource;
  readonly by: Check | 'impd';

  // the disk, and for "sleeping" the memory
  readonly files: FilesID;
  readonly start: 'running' | 'stopped' | 'sleeping';

  // a move and a restore keep theirs
  readonly id?: ImpID;
  readonly claim?: Claim;

  // whose operation it is; none for impd itself
  readonly startedBy?: Owner;

  // last in the transaction, once the imp holds its files; no restart repeats it
  readonly also?: Also;

  // the name whose place in the memory queue it takes
  readonly chargeAs?: string;
}

export interface Retry {
  readonly caller: string;
  readonly key: string;
  readonly request: Json;
}

// A create that its caller may send again. A known key gives the first imp, or CONFLICT when the
// request differs. "resolve" runs for a new key alone.
export interface RetriedImp {
  readonly retry: Retry;
  readonly resolve: () => Promise<NewImp | Refused>;
}

export interface CreatedImp {
  readonly id: ImpID;
  readonly operationID: string;
  readonly isRetry: boolean;
  readonly left: readonly Left[];
  readonly ended: Promise<Imp | Refused>;
}

// what a VM has used since it started, as the host counts it
export interface VmCounters {
  readonly cpuMs: number;
  readonly throttledMs: number;
  readonly receivedBytes: number;
  readonly sentBytes: number;
}

// The memory is as it is now, and null when nobody can say. "resident" counts the pages that VMs
// share, and "ram" leaves them out.
export interface VmUsage extends VmCounters {
  readonly ramMib: number | null;
  readonly residentMib: number | null;
  readonly pluggedMib: number | null;
}

export interface PoolMemory {
  readonly totalMib: number;
  readonly freeMib: number;
}

export interface HostMemoryView {
  readonly totalMib: number;
  readonly usedMib: number;

  // kept for the imps that the operator gave priority
  readonly keptMib: number;
  readonly pool: PoolMemory | null;

  // now: it would start, and nobody would sleep for it. after-sleep: it would start if every idle
  // imp that may sleep did. A refusal says why it can't. null when nothing was asked.
  readonly fit: 'now' | 'after-sleep' | Refused | null;
}

// a hidden imp is not, or not yet, one of this host's; whoever reads many says whether it wants those
export type Which = 'shown' | 'all';

export interface ImpName {
  readonly project: string | null;
  readonly name: string;
}

// "wake" starts the imp if it has to. "wait" waits for a change under way, and is refused when the
// imp doesn't run after it. "now" is refused when the imp isn't running and free this moment.
export interface UseRequest {
  // the opener's own name for the use, for whoever shows them; null counts nothing
  readonly countAs: string | null;

  // somebody sent a request from outside: also writes lastRequestAtMs, when it opens and when it ends
  readonly isRequest?: true;

  readonly mode: 'wake' | 'wait' | 'now';
}

export interface GuestAddress {
  readonly address: string;
}

export interface ImpNews {
  // null for a new imp
  readonly before: Imp | null;

  // null for a removed one
  readonly after: Imp | null;
}

export interface SentMemory {
  readonly notes: MemoryNotes;
}

export type WantedName = Pick<Definition, 'name' | 'project' | 'servicePorts'>;

export type MemoryQuestion = Pick<Definition, 'name' | 'memoryMib' | 'maxMemoryMib'>;

type WithHeld<T> = (held: Held) => Promise<T>;

type ClaimAsk = Ask & { readonly token: ClaimToken };

type ClaimChange = ImpChange & { readonly claim: Claim | null };

export interface Imps {
  // Two plain reads. They wait for nothing, wake nothing and change nothing. readImp also finds a
  // hidden imp.
  readonly readImp: (ref: ImpID | ImpName, trx?: Trx) => Promise<Imp | null>;
  readonly listImps: (which: Which, trx?: Trx) => Promise<readonly Imp[]>;

  // Makes the row match the host when its VM or its memory is gone. It only tries for the turn, and
  // answers with the row as it is while a change is under way.
  readonly repairImp: (id: ImpID) => Promise<Imp | null>;

  // Waits for a turn, repairs the imp, checks, and runs the work. Throws inside another turn or a
  // transaction, also when the other imp is free. So do createImp, and openGuest but for "now".
  readonly withImp: <T>(ask: Ask, work: WithHeld<T>) => Promise<T | Refused>;

  // the same turn, or BUSY at once
  readonly tryWithImp: <T>(ask: Ask, work: WithHeld<T>) => Promise<T | Refused>;

  // Counts the use before it waits for anything. A counted use writes lastActiveAtMs when it opens
  // and when it ends.
  readonly openGuest: (ask: Ask, how: UseRequest) => Promise<OpenGuest | Refused>;

  // From memory, at once. By address it is null unless the lease is open, and an address changes
  // hands, so ask again after each wait. By imp it answers for an open lease or a shut one.
  readonly findLease: (of: ImpID | GuestAddress) => SlotLease | null;

  // the refusal that createImp would give for these names, against the imps that are here and
  // against each other; reserves nothing
  readonly findNameClash: (wanted: readonly WantedName[]) => Promise<Refused | null>;

  // null when that VM is gone
  readonly readUsage: (vmID: string) => Promise<VmUsage | null>;

  // Changes what an imp is, in the caller's transaction, with no turn. An empty change only checks.
  // Changing a claim takes the token of the claim that is there. The proof of this transaction, such
  // as the one that rows of a stop get, needs no other check.
  readonly writeImp: {
    (trx: Trx, ask: Ask | WritableImp, change: ImpChange): Promise<WritableImp | Refused>;
    (trx: Trx, ask: ClaimAsk, change: ClaimChange): Promise<WritableImp | Refused>;
  };

  // Everything that makes the imp what it is. Refused when a part can't take this path. For "move"
  // it throws unless the imp is claimed.
  readonly exportImp: <P extends CopyPath>(
    trx: Trx,
    imp: WritableImp,
    path: P,
  ) => Promise<ImpCopy<P> | Refused>;

  // takes away each right that the copy doesn't have, and adds nothing
  readonly narrowImp: (trx: Trx, imp: WritableImp, to: ImpCopy<'move'>) => Promise<void>;

  // for a copy that came from another host or a backup
  readonly parseCopy: <P extends CopyPath>(path: P, json: Json) => ImpCopy<P> | Refused;

  // The only way an imp comes to be. Returns once the row and the stored work have committed.
  readonly createImp: (imp: NewImp | RetriedImp) => Promise<CreatedImp | Refused>;

  // After each commit, in order, outside the turn that made it. To a follower of shown imps, one
  // that hides is removed, and one that stops hiding is new.
  readonly followImps: (which: Which, listener: (change: ImpNews) => void) => () => void;
  readonly readHostFacts: () => HostFacts;

  // answered by the function that grants memory; reserves nothing
  readonly readHostMemory: (question?: MemoryQuestion) => Promise<HostMemoryView>;

  // Why this memory would not wake on a host, this one unless told. Empty when it would. A system
  // drive that this host lacks is no reason: it comes with the files.
  readonly readColdReasons: (
    of: ImpID | SentMemory,
    host?: HostFacts,
  ) => Promise<readonly string[]>;
}
