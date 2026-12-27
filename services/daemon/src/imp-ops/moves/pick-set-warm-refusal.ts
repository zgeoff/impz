import type { MoveHeader } from '../../features/moves/move-header';
import type { SnapshotMeta } from '../../vm/sleep/snapshot-meta';
import type { MoveTicketWarm } from './move-ticket-warm';

// What a receiver found out about the warm part of a fetched set, each fact read already
export interface SetWarmFacts {
  readonly slot: number | null;
  readonly ticket: Readonly<MoveTicketWarm>;
  readonly header: NonNullable<MoveHeader['warm']>;

  // this host's own path for the drive, which a snapshot reopens by path
  readonly ownDrivePath: string;
  readonly artifacts: Readonly<{ sleep: number; drive: number; other: number }>;

  // the sleep artifact's own meta, which the wake reads, or null when it does not parse
  readonly sleep: Readonly<{
    meta: SnapshotMeta | null;
    vmstateBytes: number | null;
    memBytes: number | null;
  }>;

  // the drive artifact's part, when the ticket needs one and the set carries one
  readonly drive: Readonly<{ sha256: string | null; bytes: number | null }> | null;

  // what this host reads of its own: the snapshot's facts against this host, the guest's link, and
  // whether the memory loads here
  readonly mismatches: readonly string[];
  readonly linkRefusal: string | null;
  readonly coldBootReason: string | null;
}

export interface SetWarmRefusal {
  readonly code: 'BAD_REQUEST' | 'CONFLICT';
  readonly message: string;
}

// The first refusal of the warm part of a set's header and artifacts, or null when this host takes
// it. The set's own artifacts are what the wake reads, so the header's copy of the meta is only
// compared with them.
export function pickSetWarmRefusal(facts: Readonly<SetWarmFacts>): SetWarmRefusal | null {
  const wanted = facts.ticket.isDriveNeeded ? 1 : 0;

  if (
    facts.artifacts.sleep !== 1 ||
    facts.artifacts.drive !== wanted ||
    facts.artifacts.other > 0
  ) {
    return {
      code: 'BAD_REQUEST',
      message: `the set holds ${String(facts.artifacts.sleep)} sleep, ${String(facts.artifacts.drive)} system-drive and ${String(facts.artifacts.other)} other artifacts, which is not the memory and drive that its ticket approved`,
    };
  }

  const meta = facts.sleep.meta;

  if (meta === null) {
    return { code: 'BAD_REQUEST', message: "the sleep artifact's meta is not a snapshot's meta" };
  }

  if (meta.fork !== undefined) {
    return { code: 'CONFLICT', message: 'its memory is a fork whose first wake has not run' };
  }

  if (facts.mismatches.length > 0) {
    return {
      code: 'CONFLICT',
      message: `this host cannot load the memory: ${facts.mismatches.join('; ')}`,
    };
  }

  if (facts.header.move.slot !== facts.slot) {
    return {
      code: 'CONFLICT',
      message: `the ticket keeps slot ${String(facts.slot)}, not slot ${String(facts.header.move.slot)}`,
    };
  }

  if (facts.linkRefusal !== null) {
    return { code: 'CONFLICT', message: `this host cannot take the guest: ${facts.linkRefusal}` };
  }

  return pickMetaRefusal(facts, meta) ?? pickDriveRefusal(facts);
}

function pickMetaRefusal(facts: Readonly<SetWarmFacts>, meta: SnapshotMeta): SetWarmRefusal | null {
  const header = facts.header;

  if (meta.memoryMib !== header.meta.memoryMib || meta.ramMib !== header.meta.ramMib) {
    return { code: 'BAD_REQUEST', message: "the sleep artifact's memory is not the header's" };
  }

  if (facts.sleep.vmstateBytes !== facts.ticket.vmstateBytes) {
    return {
      code: 'BAD_REQUEST',
      message: "the memory's state is not the length that was approved",
    };
  }

  if (facts.sleep.memBytes !== facts.ticket.memBytes) {
    return { code: 'BAD_REQUEST', message: 'the memory is not the length that was approved' };
  }

  const named = [meta.systemDrive, header.vm?.systemDrive ?? facts.ticket.driveSha256];

  if (named.some((sha256) => sha256 !== facts.ticket.driveSha256)) {
    return {
      code: 'BAD_REQUEST',
      message: 'the memory reopens a system drive that was not approved',
    };
  }

  if (
    meta.systemDrivePath !== facts.ownDrivePath ||
    (header.vm !== null && header.vm.systemDrivePath !== facts.ownDrivePath)
  ) {
    return {
      code: 'BAD_REQUEST',
      message: `the snapshot's drive is not at ${facts.ownDrivePath}`,
    };
  }

  return null;
}

function pickDriveRefusal(facts: Readonly<SetWarmFacts>): SetWarmRefusal | null {
  const drive = facts.drive;

  if (
    drive !== null &&
    (drive.sha256 !== facts.ticket.driveSha256 || drive.bytes !== facts.ticket.driveBytes)
  ) {
    return { code: 'BAD_REQUEST', message: 'the system drive is not the one that was approved' };
  }

  if (facts.coldBootReason !== null) {
    return {
      code: 'CONFLICT',
      message: `the memory snapshot cannot load here: ${facts.coldBootReason}`,
    };
  }

  return null;
}
