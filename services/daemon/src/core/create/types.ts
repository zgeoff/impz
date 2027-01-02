import type { EgressPolicy, GuestArch, ImageSource, PrincipalId } from '@impz/api';
import type {
  FinalStepOutput,
  JsonValue,
  OperationDefinition,
  StepContext,
  UndoContext,
} from '@impz/durable';
import type { Subnet } from '@impz/shared/addresses/parse-ipv4';
import type { ImpDatabase, ImpQueries, ImpTransaction } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { DiskOperations } from '../drivers/disk/types';
import type { GuestLink } from '../drivers/network/slot-lease';
import type { ArtifactService } from '../files/artifacts/types';
import type { ImpRecord } from '../rows/list-imps';
import type { ServicePorts } from '../rows/service-ports-schema';
import type { Refused } from '../tables/refused';
import type { HeldRecord } from '../turns/types';
import type { Claim, ClaimToken } from '../write-imp/claim';
import type { StoredImp } from '../write-imp/stored-imp';
import type { HttpsHosts } from './find-https-label';

export type CreateParams = Record<string, JsonValue>;

// Refuses when the caller, as its credential's rows hold it now, may not make this imp from its
// sources.
export type CheckCreate = (queries: ImpQueries) => Promise<Refused | null>;

interface NewImpImage {
  readonly id: string;
  readonly name: string;
  readonly digest: string;
  readonly arch: GuestArch;
  readonly source: ImageSource;
  readonly storageKey: string;
}

// an image that this host doesn't hold, which an imp with a whole disk of its own still names
interface MissingImage {
  readonly kind: 'absent';
  readonly name: string;
  readonly digest: string;
  readonly arch: GuestArch;
}

export interface CreateImpInput {
  readonly claim?: Claim;
  readonly name?: string | undefined;

  // an absent image only with a whole disk from elsewhere, in `diskFiles`
  readonly image: NewImpImage | MissingImage;

  // the saved files that the disk is copied from, when they are not the image's own; the imp holds
  // them from its first moment
  readonly diskFiles?: { readonly id: string; readonly diskBytes: number };
  readonly vcpus?: number | undefined;
  readonly memoryMib?: number | undefined;

  readonly maxMemoryMib?: number | undefined;
  readonly httpPort?: number | undefined;
  readonly policy?: EgressPolicy | undefined;
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;

  // the private networks to put the imp on, by name; a restore makes the ones that are missing
  readonly networks?: readonly string[] | undefined;
  readonly makesNetworks?: boolean;

  readonly diskMib?: number | undefined;

  readonly isRoomHeld?: boolean;

  // the memory that was saved with `diskFiles`, and the link of the guest in it; the imp starts
  // asleep with it in place of a boot
  readonly memoryFiles?: { readonly id: string; readonly link: GuestLink };

  readonly imageDigest?: string;

  // the image of an imp that brings its own disk, when its files are still here
  readonly imageArtifactId?: string | null;

  readonly isIdentityResetPending?: boolean;

  readonly isBackedUp?: boolean | undefined;

  readonly id?: string;
  readonly isDiskGrowPending?: boolean;

  readonly priorityName?: string;

  readonly owner?: PrincipalId | null;

  // checks whether the source of a copied imp is still what the copy was made of, and whether the
  // caller can still copy it, first in the transaction that writes the imp's row
  readonly checkCopySource?: (trx: ImpTransaction) => Promise<Refused | null>;
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;

  // the ports of the services that a copied disk brings, each with an address of its own
  readonly servicePorts?: ServicePorts | undefined;

  // runs before the create starts and in the transaction that writes the imp's row; left out for an
  // imp that impd makes for itself
  readonly checkCreate?: CheckCreate;

  // runs last in the transaction that writes the imp's row, so what it writes commits with the row,
  // and a refusal leaves no imp
  readonly onInserted?: (trx: ImpTransaction, imp: StoredImp) => Promise<Refused | null>;
}

interface NewImpPolicy {
  readonly policy: EgressPolicy;

  // by name; a missing one is made, or refuses the create
  readonly networks: readonly string[];
  readonly makesNetworks: boolean;
}

export interface NewImpEgress {
  readonly checkPolicy: (policy: EgressPolicy) => Refused | null;

  // writes what a new imp may reach, in the transaction that makes the imp
  readonly writeNewPolicy: (
    trx: ImpTransaction,
    impID: string,
    chosen: NewImpPolicy,
    token?: ClaimToken,
  ) => Promise<Refused | null>;
}

export interface NewImpDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly config: {
    readonly https: HttpsHosts | null;
    readonly guestArch: GuestArch;
    readonly subnet: Subnet;
    readonly defaultVcpus: number;
    readonly defaultMemoryMib: number;
    readonly defaultDiskBytes: number;
  };
  readonly host: { readonly hostCpus: number };
  readonly findAddress: (slot: number) => { readonly guestIp: string };
  readonly storage: Pick<StorageBackend, 'openPart'>;
  readonly diskBudget: { readonly requireRoom: (bytes: number) => Promise<void> };
  readonly artifacts: Pick<ArtifactService, 'holdArtifact'>;
  readonly egress: NewImpEgress;
  readonly priorityNames: Map<string, string>;

  // Records that a new imp uses the image, and changes nothing when the image's name belongs to
  // other files by now. Returns whether the name is still the image's.
  readonly writeImageUse: (
    trx: ImpTransaction,
    image: Readonly<{ id: string; name: string }>,
    atMs: number,
  ) => Promise<boolean>;
}

export interface CreateSteps {
  readonly setUpDisk: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly removeUnfinished: (ctx: Readonly<UndoContext<CreateParams>>) => Promise<void>;
  readonly boot: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly finish: (
    ctx: Readonly<StepContext<CreateParams>>,
  ) => Promise<FinalStepOutput<ImpTransaction>>;
}

// How the boot of a create failed. The operation keeps it from the commit that puts the imp in
// `error`, so a restart ends the create with the same reason.
export interface BootFailure {
  readonly code: string;
  readonly message: string;

  // whether the imp stays in `error` for a person to look into
  readonly keepsImp: boolean;
}

// How a create had ended when its clean-up first failed. The operation keeps it while the clean-up
// is tried again, so its caller has one answer.
export interface StuckCreate {
  readonly code: string;
  readonly message: string;
  readonly atMs: number;
}

export type CreateOperation = OperationDefinition<CreateParams, ImpTransaction>;

export interface CreateRequest<TInput> {
  // the create as the caller asked for it, which a retry must match
  readonly params: CreateParams;

  // null when impd makes the imp for its own work
  readonly principal: PrincipalId | null;
  readonly retryKey: string | null;

  // reads what the create needs, such as its image; a retry skips it
  readonly readInput: () => Promise<TInput | Refused>;
}

export interface RunCreateRequest<TInput> extends Omit<CreateRequest<TInput>, 'retryKey'> {
  // ends with the imp stopped, without a boot; left out, the imp boots
  readonly start?: 'stopped';

  // cancels the create when it aborts, unless the create's last step has started
  readonly signal?: AbortSignal;

  // takes the operation once its transaction has committed
  readonly onStored?: (operationID: string) => void;
}

export interface StartedCreate {
  readonly operationId: string;

  // whether the retry key named an earlier create, which this call returns
  readonly isRetry: boolean;
}

export interface ImpCreation<TInput> {
  // Returns once the imp's row and the operation are stored, and goes on with the work. A refusal
  // stores neither.
  readonly startCreate: (
    request: Readonly<CreateRequest<TInput>>,
  ) => Promise<StartedCreate | Refused>;

  // Returns the imp once it runs, or the refusal that stopped it. Throws when the host failed it.
  readonly runCreate: (request: Readonly<RunCreateRequest<TInput>>) => Promise<ImpRecord | Refused>;

  // goes on with a create that a restart cut, under its imp's turn
  readonly resumeCreate: (imp: HeldRecord, operationId: string) => Promise<void>;
  readonly steps: CreateSteps;
}

// A create that runs in this process, under its imp's lock
export interface HeldCreate {
  readonly imp: HeldRecord;
  readonly startedAtMs: number;

  // whether a restart cut an earlier run, which may have left part of a disk
  readonly isResumed: boolean;

  // whether this process copied the disk
  hasDisk: boolean;

  // the error that a step ended with, whole, for a caller that waits in this process
  failure: unknown;
  readonly timing: { recordMs?: number; cloneMs?: number };
}

export interface CreateDiskSizing {
  readonly db: ImpDatabase;
  readonly disk: Pick<DiskOperations, 'readDiskBytes' | 'growDisk'>;
  readonly fitFilesystem: (imp: HeldRecord) => Promise<boolean>;
}
