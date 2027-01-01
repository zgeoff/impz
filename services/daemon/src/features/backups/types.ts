import type { BackupRestore, GuestArch, ImpState } from '@impz/api';
import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import type { FetchFiles, HostPart, SavedHostPart } from '../../core/definition/host-part';
import type { CopyParts, ImpCopy, Left } from '../../core/definition/types';
import type { Files, Hold, Holder, SavedFiles } from '../../core/files/types';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Json, Log, Trx } from '../../core/tables/types';
import type { Definition } from '../../core/write-imp/imp';
import type { BackupManifest, SavedDisk } from './backup-manifest';
import type { BackupStateFile } from './create-backup-state';
import type { LegacyImp } from './legacy-manifest';
import type { Restic } from './restic';

// the files and folders of backups on this host
interface BackupPaths {
  readonly directoryPath: string;

  // what a run uploads
  readonly tree: string;
  readonly cache: string;
  readonly state: string;

  // what a restore has downloaded
  readonly restoreDir: string;
}

// where each file sits in the tree that a run uploads
interface BackupLayout {
  readonly manifest: string;
  readonly database: string;
  readonly buildDisk: (impID: string) => string;
  readonly buildCheckpointDisk: (impID: string, checkpointID: string) => string;
  readonly buildImageDir: (digest: string) => string;
}

// what the disks of a run became in the tree; a file that the host has lost is in none of them
export interface BackupTree {
  readonly impIds: ReadonlySet<string>;
  readonly checkpointIds: ReadonlySet<string>;
  readonly imageDigests: ReadonlySet<string>;
  readonly close: () => Promise<void>;
}

interface TreeFile {
  readonly key: string;
}

interface TreeRequest {
  readonly imps: readonly (TreeFile & {
    readonly impId: string;
    readonly checkpoints: readonly (TreeFile & { readonly id: string })[];
  })[];
  readonly images: readonly (TreeFile & { readonly digest: string })[];
}

export interface BackupStorage {
  readonly kind: 'xfs' | 'zfs';

  // puts the disks in the tree, without a copy of their blocks
  readonly openBackupTree: (request: TreeRequest) => Promise<BackupTree>;
}

export interface BackupRoom {
  // refuses when the disk has no room for `bytes`
  readonly requireRoom: (bytes: number) => Promise<void>;
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T>;
}

// an imp as far as it has addresses: its own, and one for each service with a port
export interface NamedImp {
  // left out for an imp that isn't there yet
  readonly id?: string;
  readonly project: string | null;
  readonly name: string;
  readonly servicePorts: Definition['servicePorts'];
}

// why an imp can't have its addresses beside the imps that are here
export type NameRefusal =
  | {
      readonly kind: 'taken';
      readonly message: string;
      readonly label: string;
      readonly holder: NamedImp;

      // whether the address is a service's, on either side
      readonly isOfService: boolean;
    }
  | { readonly kind: 'unusable'; readonly message: string };

export type FindNameRefusal = (claim: NamedImp, present: readonly NamedImp[]) => NameRefusal | null;

type KeptCopy = ImpCopy<'kept'>;

// how the host writes and reads what a backup says of an imp
interface BackupCopies {
  readonly exportCopy: (
    definition: Definition,
    parts: CopyParts,
    left: readonly Left[],
  ) => KeptCopy;
  readonly parseCopy: (json: unknown) => KeptCopy | Refused;

  // the same for a backup of version 1
  readonly parseLegacyCopy: (
    imp: Omit<LegacyImp, 'absentImageName'>,
    imageName: string,
  ) => KeptCopy | Refused;
}

// what this host does for backups besides its imps
export interface BackupPorts {
  readonly copies: BackupCopies;
  readonly findNameRefusal: FindNameRefusal;
  readonly paths: BackupPaths;
  readonly layout: BackupLayout;
  readonly guestArch: GuestArch;

  // the log of backups, or of the backup of one imp
  readonly buildLog: (impName?: string) => Log;

  // the code that a caller reads from an error of another part; null for an internal error
  readonly readErrorCode: (error: unknown) => string | null;
  readonly buildDigestTag: (digest: string) => string;
  readonly writeFileDurably: (path: string, content: string) => void;

  // writes the blocks of `target` that differ from those of `source`
  readonly writeChangedBlocks: (source: string, target: string) => Promise<unknown>;
}

export interface BackupProgress {
  readonly intervalMs: number;

  // when the last run that worked ended, or impd's start when none ever did
  lastSuccessMs: number;

  // null once a run works
  failure: { readonly code: string | null } | null;
}

// A disk that a backup holds. A backup of version 1 can lack how much of the disk is in use.
export interface RestorableDisk extends Omit<SavedDisk, 'usedBytes'> {
  readonly usedBytes: number | null;
}

// what the part of images says about one image, under one of its names
export interface SavedImage {
  readonly filesID: string;
  readonly name: string;
  readonly digest: string;
  readonly arch: GuestArch;
}

export interface SavedImages extends SavedHostPart {
  readonly images: readonly SavedImage[];

  // Brings back one image for one imp, and answers what it could not bring.
  readonly restoreImage: (image: SavedImage, fetch: FetchFiles) => Promise<readonly Left[]>;
}

export interface BackupHostParts {
  readonly images: HostPart<SavedImages>;

  // the parts with no files, in the order that a restore brings them back
  readonly others: readonly HostPart[];
}

// saved files that a part names, which the run holds until its upload has ended
export interface HeldPartFile {
  readonly id: string;

  // names their folder in the backup
  readonly digest: string;
  readonly storageKey: string;
  readonly origin: string | null;
  readonly createdAtMs: number;
}

export interface HeldPart {
  readonly value: Json;
  readonly files: readonly HeldPartFile[];
}

export interface HeldHostParts {
  readonly images: readonly SavedImage[];
  readonly parts: Readonly<Record<string, HeldPart>>;
}

export interface SavedPart {
  readonly name: string;
  readonly saved: SavedHostPart;
}

export interface RestoreManifest {
  readonly imps: readonly RestorableImp[];
  readonly images: SavedImages;
  readonly imageFiles: readonly RestorableDisk[];

  // what the other parts of the host saved, by name
  readonly partValues: Readonly<Record<string, Json>>;

  // left out for good, because each was made with backup off
  readonly excluded: readonly LeftOutImp[];

  // left out of this backup alone
  readonly skipped: BackupManifest['skipped'];

  // the copy of the database of a version 1 backup, the one place where it keeps tokens and secrets
  readonly legacyDatabase: { readonly path: string; readonly sizeBytes: number } | null;
}

// The image an imp was made from. A missing one was on the host, and the backup says nothing about
// it; an absent one wasn't on the host either.
export type SavedImageRef =
  | { readonly kind: 'saved'; readonly image: SavedImage }
  | { readonly kind: 'missing' }
  | { readonly kind: 'absent' };

// An imp of a backup, as a restore reads it from a manifest of any version
export interface RestorableImp {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly servicePorts: Definition['servicePorts'];
  readonly copy: KeptCopy;
  readonly image: SavedImageRef;
  readonly disk: RestorableDisk;

  // oldest first
  readonly checkpoints: readonly RestorableCheckpoint[];
}

interface RestorableCheckpoint {
  readonly label: string | null;
  readonly disk: RestorableDisk;
}

export interface LeftOutImp {
  // null in a backup of version 1 from before it recorded the ID and the project
  readonly id: string | null;
  readonly project: string | null;
  readonly name: string;
}

export type RestoredImp = BackupRestore['imps'][number];

export type SkippedGrant = BackupRestore['skippedGrants'][number];

export type LoweredCpuLimit = NonNullable<BackupRestore['loweredCpuLimits']>[number];

export interface RestoredFilesDeps extends Pick<BackupPorts, 'writeChangedBlocks'> {
  readonly files: Pick<Files, 'createFiles' | 'listFiles'>;
  readonly restic: Pick<Restic, 'restore'>;

  // keeps the downloaded files of the imp that is being restored; the next start drops it
  readonly restoreHold: Hold;
}

// an imp that is on this host, as far as a backup or a restore asks about it
export interface HostImp extends NamedImp {
  readonly id: string;
  readonly state: ImpState;
  readonly error: string | null;
  readonly isBackedUp: boolean;

  // whether nothing can write its disk now, because it has no VM
  readonly isAtRest: boolean;

  // whether its claim keeps it from callers, as while a move brings it here
  readonly isHidden: boolean;
}

interface SavedCheckpoint {
  readonly id: string;
  readonly label: string | null;
  readonly createdAt: Date;
  readonly diskBytes: number;
  readonly storageKey: string;

  // the imp whose disk it holds, and whether that imp still waited for a new identity
  readonly identity?: { readonly origin: string; readonly wasPending: boolean } | undefined;
}

// what the host says about one imp, before its image and its checkpoints have a place in a backup
export interface BackupImp {
  readonly definition: Definition;
  readonly parts: Required<Pick<CopyParts, 'grants' | 'network-policy'>>;
  readonly left: readonly Left[];

  // oldest first
  readonly checkpoints: readonly SavedCheckpoint[];

  // undefined when the host holds no copy of the image that the imp was made from
  readonly image: { readonly id: string; readonly digest: string } | undefined;
}

interface DiskCaptureRequest {
  readonly id: FilesID;
  readonly holder: Holder;
  readonly onWarning: (phase: 'freeze' | 'thaw', error: unknown) => void;
}

interface CapturedFiles {
  readonly storageKey: string;
  readonly wasPending: boolean;
  readonly isSynced: boolean;
}

// an imp in its turn
export interface HeldImp {
  readonly imp: HostImp;
  readonly readSaved: (trx: Trx) => Promise<BackupImp>;

  // Copies the disk. An imp that can't freeze its disk, or sleeps, is copied as it is.
  readonly capture: (request: DiskCaptureRequest) => Promise<CapturedFiles>;
}

interface DiskRevision {
  readonly impID: string;
  readonly isAtRest: boolean;
  readonly revision: number;
}

interface LastSuccess {
  readonly snapshotID: string;
  readonly finishedAtMs: number;
}

// the rows of the host that backups reads and writes
export interface BackupStore {
  readonly listImps: (trx?: Trx) => Promise<readonly HostImp[]>;
  readonly readImp: (id: string) => Promise<HostImp | undefined>;

  // The revision of a disk goes up with each change that its imp could have made to it. The list
  // has every imp that a backup holds.
  readonly readDiskRevision: (impID: string) => Promise<number | null>;
  readonly listDiskRevisions: (trx: Trx) => Promise<readonly DiskRevision[]>;

  // a copy of a disk, and the revision of the disk that it was made from, if a run recorded it
  readonly requireDiskCopy: (
    trx: Trx,
    id: FilesID,
  ) => Promise<{ readonly storageKey: string; readonly revision: number | null }>;
  readonly writeCopyRevision: (trx: Trx, id: FilesID, revision: number) => Promise<void>;
  readonly requireImageFiles: (trx: Trx, id: FilesID) => Promise<Omit<HeldPartFile, 'digest'>>;

  // null while the database has no run that worked
  readonly readLastSuccessMs: () => Promise<number | null>;
  readonly writeLastSuccess: (trx: Trx, success: LastSuccess) => Promise<void>;
}

// the whole database of the host, as a file
export interface DatabaseFiles {
  readonly readBytes: () => Promise<number>;

  // without what nobody may restore, such as an open sign-in
  readonly writeCopy: (path: string) => Promise<void>;

  // removes what a crash left of a copy
  readonly removePartialCopy: (path: string) => void;
}

// the copy of the database of a version 1 backup, brought to the tables of this impd
export interface DatabaseCopy {
  readonly listImps: () => Promise<readonly HostImp[]>;

  // what the parts without files saved, by name
  readonly readParts: () => Promise<Readonly<Record<string, Json>>>;
  readonly close: () => Promise<void>;
}

export interface RestoredImage {
  // the image that is here; undefined for one that isn't, as the imp's disk is whole without it
  readonly saved: SavedImage | undefined;
  readonly name: string;
  readonly arch: GuestArch;
}

// an imp to make from what a backup says of it
interface WantedImp {
  readonly id: string;
  readonly name: string;
  readonly copy: KeptCopy;
  readonly image: RestoredImage;
  readonly needsNewIdentity: boolean;
  readonly cpuLimit: number | null;
}

export interface RestoredCheckpoint {
  readonly id: FilesID;
  readonly label: string | null;
}

export interface RestoredFiles {
  // oldest first
  readonly checkpoints: readonly RestoredCheckpoint[];
  readonly disk: Pick<SavedFiles, 'id' | 'diskBytes'>;
}

interface CreatedImp {
  readonly imp: RestoredImp;

  // the grants that this host refuses
  readonly refused: readonly Omit<SkippedGrant, 'imp'>[];
}

export interface BackupImps {
  readonly tryWithImp: <T>(
    id: string,
    action: (held: HeldImp | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;
  readonly readHostCpus: () => number;

  // throws for a name that impd keeps for itself
  readonly requireFreeName: (imp: NamedImp) => void;

  // Throws for an imp that this host can't make. What it answers makes the imp, stopped and with all
  // that it had, in one commit.
  readonly prepareImp: (
    wanted: WantedImp,
  ) => Promise<(files: RestoredFiles) => Promise<CreatedImp>>;
}

export type Transact = <T>(work: (trx: Trx) => Promise<T | Refused>) => Promise<T | Refused>;

export interface RestoredImpDeps extends RestoredFilesDeps, Pick<BackupPorts, 'buildLog'> {
  readonly store: Pick<BackupStore, 'readImp'>;
  readonly imps: Pick<BackupImps, 'prepareImp' | 'readHostCpus'>;
  readonly files: Pick<Files, 'createFiles' | 'dropFiles' | 'listFiles'>;
  readonly transact: Transact;
}

// who asked for a piece of work, and how it ends early
export interface BackupCall {
  // Runs once the work's turn has come. It rejects when the caller may no longer ask.
  readonly requireLive: () => Promise<unknown>;

  // once it is aborted, the work ends at the next place where it can stop
  readonly signal: AbortSignal;
}

export interface RestoreInput {
  readonly name?: string | undefined;
  readonly all?: boolean | undefined;
  readonly at?: Date | undefined;
  readonly as?: string | undefined;
  readonly merge?: boolean | undefined;
}

export interface RestoreDeps
  extends
    RestoredImpDeps,
    Pick<
      BackupPorts,
      'buildDigestTag' | 'copies' | 'findNameRefusal' | 'guestArch' | 'layout' | 'paths'
    > {
  readonly store: Pick<BackupStore, 'listImps' | 'readImp'>;
  readonly imps: Pick<BackupImps, 'prepareImp' | 'readHostCpus' | 'requireFreeName'>;

  // the image here that has the digest, whatever its name is by now
  readonly readImage: (
    image: Pick<SavedImage, 'digest' | 'name'>,
  ) => Promise<{ readonly name: string } | undefined>;
  readonly openCopy: (path: string) => Promise<DatabaseCopy>;
  readonly hostParts: BackupHostParts;
  readonly restic: Pick<Restic, 'unlock' | 'listSnapshots' | 'dump' | 'restore'>;
  readonly diskBudget: Pick<BackupRoom, 'withRoom'>;
  readonly now: () => Date;
  readonly state: BackupStateFile;
}
