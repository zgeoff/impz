import type { EgressPolicy, ImpAttributes } from '@impz/api';
import type { CopyPath } from '../../core/definition/define-copy-part';
import type { Refused } from '../../core/tables/refused';
import type { ImpID, Trx } from '../../core/tables/types';
import type { Imp, WritableImp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { AllowRules } from './build-allow-rules';
import type { Rows } from './generated-tables';

// An imp as this service sees it: who it is, and where its guest sits on the host's network.
export interface PolicyGuest extends ImpAttributes {
  readonly slot: number;
  readonly guestIp: string;
  readonly isHidden: boolean;

  // an image builder reaches the test registry, which no other guest does
  readonly isBuilder: boolean;
}

export interface PolicyGuests {
  readonly listGuests: () => Promise<readonly PolicyGuest[]>;
  readonly readGuest: (impID: string) => Promise<PolicyGuest | undefined>;
}

// Where a guest's traffic comes from, for as long as the imp holds this place on the host's network.
export interface PolicyLease {
  readonly leaseID: string;
  readonly address: string;
  readonly address6: string | null;
}

export interface PolicyLeases {
  // the lease that the imp holds, in any state
  readonly readImpLease: (impID: string, trx?: Trx) => Promise<PolicyLease | null>;

  // the lease ID of each imp that holds one, by the imp's ID
  readonly listLeaseIDs: () => Promise<ReadonlyMap<string, string>>;

  // null once the lease has ended
  readonly readLease: (leaseID: string) => Promise<PolicyLease | null>;

  // the slots of imps that are being removed and have let their network go, a new set at each call
  readonly readReleasedSlots: () => Promise<Set<number>>;
}

// A lease as the guest network hands it over, with the addresses that its traffic comes from.
export interface SourceLease {
  readonly leaseId: string;
  readonly outsideIp: string;
  readonly outsideIp6: string | null;
}

export interface OpenLease {
  readonly slot: number;
  readonly leaseId: string;
}

interface LeaseSearch {
  // a socket that has closed gives no address, which finds no lease
  readonly outsideIp: string | undefined;
}

// The open lease whose traffic comes from the address, or null when there is none.
export type FindLease = (by: LeaseSearch) => OpenLease | null;

export type StartTimer = (fire: () => void, durationMs: number) => () => void;

// a stored order to end the connections of a lease, or those between two leases
export interface OwedFlush {
  readonly id: string;

  // the imps that held the leases when the order was stored
  readonly impIDs: readonly ImpID[];

  // false when an earlier change stored it, and it is still to be done
  readonly isNew: boolean;
}

interface ImpNews {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

// The part of the core that the service writes through. A start waits for this service while it holds
// the imp's turn, so a call that waits for a turn could wait for ever: the compiler refuses one.
export interface PolicyImps {
  readonly writeImp: ImpWriter['writeImp'];
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
  readonly followImps: (which: 'all', listener: (news: ImpNews) => void) => () => void;
  readonly withImp?: never;
  readonly tryWithImp?: never;
  readonly openGuest?: never;
}

export interface PolicyAnswer {
  // stored, and in force for each new connection
  readonly policy: EgressPolicy;

  // null when every connection that the policy forbids has ended, else why one may still be open
  readonly stillOpen: string | null;
}

export interface EgressSlot {
  readonly impId: string;
  readonly name: string;
  readonly slot: number;
  readonly guestIp: string;
  readonly policy: EgressPolicy;
  readonly isBuilder: boolean;
}

export interface SlotView {
  readonly leaseID: string;
  readonly entry: EgressSlot;
  readonly rules: AllowRules;
}

export interface NetworkMember {
  readonly network: string;
  readonly impId: string;
  readonly name: string;
  readonly project: string | null;
  readonly slot: number;
  readonly guestIp: string;
}

export type NetworkRow = Rows['own']['networks'];

export interface NetworkGuest {
  readonly network: string;
  readonly guest: PolicyGuest;
}

export interface PolicyStore {
  // an imp with no row, or with one that impd can't read, may reach nothing
  readonly readPolicy: (impID: string, trx?: Trx) => Promise<EgressPolicy>;

  // the names of the imp's networks, in order
  readonly readNetworks: (impID: string, trx?: Trx) => Promise<string[]>;

  // what a copy of the imp takes along; its networks go into a backup alone
  readonly readCopied: (path: CopyPath, impID: string, trx?: Trx) => Promise<CopiedPolicy | null>;
  readonly readNetworkByName: (name: string, trx?: Trx) => Promise<NetworkRow | undefined>;
  readonly listNetworks: () => Promise<readonly NetworkRow[]>;
  readonly listNetworkGuests: () => Promise<NetworkGuest[]>;
  readonly listMembers: () => Promise<NetworkMember[]>;
  readonly listSlots: () => Promise<EgressSlot[]>;
  readonly readSlot: (impID: string) => Promise<EgressSlot | undefined>;
}

// a policy as its row holds it, which a value that impd can't read keeps
export interface StoredPolicy {
  readonly mode: string;
  readonly allow: string;
}

interface CopiedPolicy extends EgressPolicy {
  readonly networks: readonly string[];
}

export interface NewImpPolicy {
  readonly policy: EgressPolicy;
  readonly networks: readonly string[];

  // a restore makes the networks that the host lacks, and a create refuses them
  readonly makesNetworks: boolean;
}

export type WriteNewImpPolicy = (
  trx: Trx,
  imp: WritableImp,
  chosen: NewImpPolicy,
) => Promise<Refused | null>;
