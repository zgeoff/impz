import type { WarmHost } from '@impz/api';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import type { SendOutcome, SendPhase } from '../../platform/db/types';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import type { SleepMemory } from '../../vm/sleep/types';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpGrants } from '../imp-grants';
import type { ImpOpsConfig } from '../imp-ops-config';
import type { PeerRanges } from './build-peer-ranges';
import type { Receipt } from './build-ticket-header';
import type { PeerDeps } from './send-to-peer';

export type ReceivedPart =
  | { readonly kind: 'part'; readonly part: number }
  | { readonly kind: 'receipt'; readonly receipt: Receipt };

// The host that signed a request, whose signature was checked against this key of the issuer
export interface PeerCaller {
  readonly issuer: string;
  readonly keyX: string;
}

export type PeerStep =
  | 'offer'
  | 'first-part'
  | 'part'
  | 'finish'
  | 'commit'
  | 'abort'
  | 'fetch'
  | 'accept'
  | 'ask'
  | 'done';

// The calls that the receiver makes on a ticket that the sender holds
export type SendCall = 'fetch' | 'accept' | 'abort' | 'ask' | 'done';

// What the sender answers to each call on a ticket: the outcome on record, or null when it has
// none, and the ticket's phase
export interface SendAnswer {
  readonly outcome: SendOutcome | null;
  readonly phase: SendPhase;
}

// A sender's ticket whose secret matched the one in the request
export interface CheckedSendTicket {
  readonly row: SendTicketRecord;
  readonly ticket: OpaqueToken;
}

// What a peer's read of a set needs to know of the open send that holds the set
export interface SetReader {
  // the set the ticket names: `move/<ticketId>`
  readonly setName: string;

  // the one host that may read it
  readonly issuer: string;
  readonly expiresAtMs: number;

  // the ticket's phase and outcome as the record holds them, for the phase table
  readonly phase: SendTicketRecord['phase'];
  readonly outcome: SendTicketRecord['outcome'];

  readonly ticketId: string;
}

// What a stream request carries: the part's number, its body when its digest matched, and whether
// the digest failed
export interface PartRequest {
  readonly part: number;
  readonly isFinish: boolean;
  readonly body: Uint8Array | null;
  readonly isBodyValid: boolean;
}

export type StreamOutcome = { readonly receipt: Receipt } | { readonly error: Error };

// the parts of a move over a set that only the composition root can reach, which are attached once
// impd has built them
export interface SetMoveReceiveParts {
  readonly imps: Pick<Imps, 'createImp' | 'destroyStagedImp' | 'lockImpId' | 'requireFreeName'>;
  readonly grants: Pick<ImpGrants, 'addGrant'>;
  readonly storage: Pick<
    StorageBackend,
    'kind' | 'createImpDisk' | 'removeImpDisk' | 'resolveImpPaths' | 'openPart'
  >;
  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;

  // what a warm move needs of this host
  readonly config: Pick<ImpOpsConfig, 'subnet' | 'guestNetns'>;
  readonly dataDir: string;
  readonly readIdentity: () => HostIdentity;
  readonly readWarmHost: () => WarmHost;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly images: Pick<ImageService, 'resolveImage'>;
  readonly peer: PeerDeps;
  readonly ranges: Pick<PeerRanges, 'isAllowed'>;
  readonly onCommitted: (name: string) => void;
  readonly wait: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly now: () => number;
}
