import type { EgressPolicy, ImpAttributes } from '@impz/api';
import type { CopyPath } from '../../core/definition/define-copy-part';
import type { Refused } from '../../core/tables/refused';
import type { ImpID, Trx } from '../../core/tables/types';
import type { Imp, WritableImp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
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

// The part of the core that the service writes through. It has no call that waits for an imp's turn,
// because a start waits for this service while it holds that turn.
export interface PolicyImps {
  readonly writeImp: ImpWriter['writeImp'];
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
}

export interface EgressSlot {
  readonly impId: string;
  readonly name: string;
  readonly slot: number;
  readonly guestIp: string;
  readonly policy: EgressPolicy;
  readonly isBuilder: boolean;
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
