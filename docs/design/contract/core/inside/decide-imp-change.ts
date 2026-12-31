import type { Claim, ClaimAnswer, ClaimToken } from '@impz/daemon/host/core/claim';
import type { State } from '@impz/daemon/host/core/imp';
import { buildRefused } from '@impz/daemon/host/core/refused';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { FilesID, HostFacts } from '@impz/daemon/host/core/types';

// The columns that say what an imp is doing. One private writer sets them, from decideImpChange.
export interface ImpStatus {
  readonly state: State;
  readonly error: string | null;
  readonly vmID: string | null;

  // the saved memory of a sleeping imp; null too for one whose wake has spent it
  readonly memory: FilesID | null;
  readonly diskBytes: number;

  // the files that the disk can't do without; the core holds them for the imp
  readonly diskNeeds: FilesID | null;

  // the next start gives the guest a name, a machine ID and keys of its own
  readonly needsNewIdentity: boolean;

  // the next start makes the guest's file system fill the disk
  readonly needsDiskGrow: boolean;

  // why the next boot will be a cold one, for "coldBoots"
  readonly nextBootCause: string | null;

  // A held imp may have no known boot ID. Readers and followers see both values.
  readonly hasHostFaultHold: boolean;
  readonly hostFaultBootID: string | null;
  readonly claim: Claim | null;
}

interface Running {
  readonly kind: 'running';
  readonly vmID: string;

  // whether the guest's file system fills the disk now
  readonly isDiskFitted: boolean;

  // booted: a cold boot, which the writer adds to "coldBoots". woke: from saved memory.
  // adopted: the guest that an earlier impd left goes on.
  readonly how: 'booted' | 'woke' | 'adopted';
  readonly bootID: string;
  readonly madeWith: HostFacts;
}

// the guest may write to its disk from now on, so this memory never wakes again
interface MemorySpent {
  readonly kind: 'memory-spent';
  readonly memory: FilesID;
}

interface Sleeping {
  readonly kind: 'sleeping';
  readonly vmID: string | null;
  readonly memory: FilesID;
}

interface Stopped {
  readonly kind: 'stopped';
  readonly vmID: string | null;

  // null for an imp that was made stopped
  readonly cause: string | null;

  // Omitted for no new fault. Null records a fault with an unknown boot ID.
  readonly hostFaultBootID?: string | null;
}

interface DiskMade {
  readonly kind: 'disk-made';
  readonly diskBytes: number;
  readonly needs: FilesID | null;
}

interface DiskSwapped {
  readonly kind: 'disk-swapped';
  readonly diskBytes: number;
  readonly needs: FilesID | null;
  readonly needsNewIdentity: boolean;
}

interface DiskGrown {
  readonly kind: 'disk-grown';
  readonly diskBytes: number;
}

// the disk isn't the size on the row, as after an older copy of the database is put back
interface DiskMeasured {
  readonly kind: 'disk-measured';
  readonly diskBytes: number;
}

// vmID is null when the host grew the file system under the imp's turn
interface DiskFitted {
  readonly kind: 'disk-fitted';
  readonly vmID: string | null;
}

// a VM that the row never named may have written to the disk; the writer dates the change
interface DiskWritten {
  readonly kind: 'disk-written';
}

// the VM is known to be gone, or it stays named because it won't die
interface Failed {
  readonly kind: 'failed';
  readonly vmID: string | null;
  readonly error: string;
  readonly isVmGone: boolean;

  // Omitted for no new fault. Null records a fault with an unknown boot ID.
  readonly hostFaultBootID?: string | null;
}

// "from" is the token that the caller holds, and null takes a free imp
interface Claimed {
  readonly kind: 'claim';
  readonly from: ClaimToken | null;
  readonly to: Claim | null;
}

// The writer checks the host and applies this fact in the same turn and transaction.
// Only that read's status object matches. Two different holds can have the same boot ID.
interface Rebooted {
  readonly kind: 'rebooted';
  readonly observed: ImpStatus;
}

interface Removed {
  readonly kind: 'removed';
}

// What happened, after it happened. A fact about a VM's end names the VM on the row, and null when
// the row names none, such as after a first boot that failed.
export type ImpFact =
  | Running
  | MemorySpent
  | Sleeping
  | Stopped
  | DiskMade
  | DiskSwapped
  | DiskGrown
  | DiskMeasured
  | DiskFitted
  | DiskWritten
  | Failed
  | Claimed
  | Rebooted
  | Removed;

interface WriteStatus {
  readonly kind: 'write';
  readonly status: ImpStatus;
}

// the row goes, and with it every row about the imp
interface DeleteRow {
  readonly kind: 'delete';
}

// null skips both the write and its event.
export type ImpDecision = WriteStatus | DeleteRow | Refused | null;

type FactKind = ImpFact['kind'];

type FactOf<Kind extends FactKind> = {
  [Each in Kind]: { readonly kind: Each } & Extract<ImpFact, { readonly kind: Each }>;
}[Kind];

// one rule for each fact, so a new fact without a rule doesn't compile
type FactRules = {
  readonly [Kind in FactKind]: (imp: ImpStatus, fact: FactOf<Kind>) => ImpDecision;
};

const FACT_RULES: FactRules = {
  running: decideRunning,
  'memory-spent': (imp, fact) =>
    imp.state === 'sleeping' && imp.memory === fact.memory
      ? write(imp, { memory: null, nextBootCause: 'a wake that did not finish' })
      : buildRefused('NOT_RUNNING', 'this imp does not sleep with that memory'),
  sleeping: decideSleeping,
  stopped: (imp, fact) =>
    decideEnd(imp, fact, { state: 'stopped', vmID: null, error: null, nextBootCause: fact.cause }),
  failed: (imp, fact) => {
    const vmID = fact.isVmGone ? null : imp.vmID;

    return decideEnd(imp, fact, { state: 'error', vmID, error: fact.error });
  },
  'disk-made': (imp, fact) =>
    imp.state === 'creating'
      ? write(imp, { diskBytes: fact.diskBytes, diskNeeds: fact.needs })
      : buildRefused('DISK_THERE', 'only a new imp gets its first disk'),
  'disk-swapped': decideSwapped,
  'disk-grown': (imp, fact) =>
    fact.diskBytes >= imp.diskBytes
      ? write(imp, { diskBytes: fact.diskBytes, needsDiskGrow: true })
      : buildRefused('DISK_SMALLER', 'a disk only grows'),
  'disk-measured': (imp, fact) =>
    write(imp, {
      diskBytes: fact.diskBytes,
      needsDiskGrow: imp.needsDiskGrow || fact.diskBytes > imp.diskBytes,
    }),
  'disk-fitted': (imp, fact) => {
    if (imp.vmID !== fact.vmID) {
      return refuseOtherVm();
    }

    const canFit =
      fact.vmID === null
        ? imp.state === 'stopped' || imp.state === 'error'
        : imp.state === 'running';

    return canFit
      ? write(imp, { needsDiskGrow: false })
      : buildRefused('NOT_RUNNING', 'the imp cannot fit its file system in this state');
  },
  'disk-written': (imp) => (imp.vmID === null ? write(imp, {}) : refuseOtherVm()),
  rebooted: (imp, fact) =>
    imp.hasHostFaultHold && imp === fact.observed
      ? write(imp, { hasHostFaultHold: false, hostFaultBootID: null })
      : null,
  claim: decideClaim,
  removed: (imp) =>
    imp.vmID === null
      ? { kind: 'delete' }
      : buildRefused('VM_ALIVE', 'an imp with a VM keeps its row'),
};

export function decideImpChange<Kind extends FactKind>(
  imp: ImpStatus,
  fact: FactOf<Kind>,
): ImpDecision {
  const rule: FactRules[Kind] = FACT_RULES[fact.kind];

  return rule(imp, fact);
}

function decideRunning(imp: ImpStatus, fact: Running): ImpDecision {
  if (imp.claim !== null && imp.claim.ownerMay !== 'run') {
    return imp.claim.refusal;
  }

  if (imp.vmID !== null && imp.vmID !== fact.vmID) {
    return buildRefused('VM_ALIVE', 'another VM of this imp is still there');
  }

  return write(imp, {
    state: 'running',
    vmID: fact.vmID,
    memory: null,
    error: null,
    needsNewIdentity: false,

    // A cold boot clears the flag even when the agent logs a failed resize and boots anyway.
    needsDiskGrow: imp.needsDiskGrow && fact.how !== 'booted' && !fact.isDiskFitted,
    nextBootCause: null,
  });
}

function write(imp: ImpStatus, change: Partial<ImpStatus>): ImpDecision {
  return { kind: 'write', status: { ...imp, ...change } };
}

function decideSleeping(imp: ImpStatus, fact: Sleeping): ImpDecision {
  if (imp.vmID !== fact.vmID) {
    return refuseOtherVm();
  }

  // the last: a wake spent the memory, and its guest never ran
  const canSleep =
    imp.state === 'running' ||
    imp.state === 'creating' ||
    (imp.state === 'sleeping' && imp.memory === null);

  return canSleep
    ? write(imp, {
        state: 'sleeping',
        vmID: null,
        memory: fact.memory,
        error: null,
        nextBootCause: null,
      })
    : buildRefused('NOT_RUNNING', 'only a running or a new imp goes to sleep');
}

function refuseOtherVm(): Refused {
  return buildRefused('OTHER_VM', 'that VM is not the one that this imp has now');
}

function decideEnd(
  imp: ImpStatus,
  fact: Stopped | Failed,
  change: Partial<ImpStatus>,
): ImpDecision {
  if (imp.vmID !== fact.vmID) {
    return refuseOtherVm();
  }

  return write(imp, {
    ...change,
    memory: null,
    ...(fact.hostFaultBootID !== undefined && {
      hasHostFaultHold: true,
      hostFaultBootID: fact.hostFaultBootID,
    }),
  });
}

function decideSwapped(imp: ImpStatus, fact: DiskSwapped): ImpDecision {
  if (imp.vmID !== null) {
    return buildRefused('VM_ALIVE', 'a VM may still write to the old disk');
  }

  // memory of the old disk must never meet the new one
  return write(imp, {
    diskBytes: fact.diskBytes,
    diskNeeds: fact.needs,
    needsNewIdentity: fact.needsNewIdentity,
    memory: null,
    state: imp.state === 'sleeping' ? 'stopped' : imp.state,
  });
}

function decideClaim(imp: ImpStatus, fact: Claimed): ImpDecision {
  if (imp.claim === null && fact.from !== null) {
    return answerClaim('CLAIM_ENDED', 'that claim has ended');
  }

  if (imp.claim !== null && imp.claim.token !== fact.from) {
    return fact.from === null
      ? imp.claim.refusal
      : answerClaim('CLAIM_CHANGED', 'another claim has this imp now');
  }

  // handed over: whoever has the token may remove the imp, and nothing else
  if (imp.claim?.ownerMay === 'remove') {
    return imp.claim.refusal;
  }

  if (fact.to?.ownerMay === 'remove' && imp.vmID !== null) {
    return buildRefused('VM_ALIVE', "an imp with a VM can't be handed over");
  }

  return write(imp, { claim: fact.to });
}

function answerClaim(code: ClaimAnswer, message: string): Refused {
  return buildRefused(code, message);
}
