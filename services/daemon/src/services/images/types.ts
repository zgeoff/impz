import type { GuestArch, ImageSource } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type * as z from 'zod';
import type { LiveCredential, LiveGuard } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Log } from '../../core/tables/types';
import type { Claim, ClaimToken } from '../../core/write-imp/claim';
import type { SavedImagesSchema } from './saved-images-schema';

// An image in the API is one name of an `image` or `template` artifact. Two names of one artifact
// are two images with one id.
export interface ImageRecord {
  readonly id: string;
  readonly name: string;
  readonly ref: string;

  // the registry's digest or the build hash, which a move carries; never the artifact's identity
  readonly digest: string;
  readonly receivedDigest: string | null;
  readonly source: ImageSource;
  readonly arch: GuestArch;

  // the ID of the imp a template was made from; null for an image, and for a template whose source
  // the upgrade could not find
  readonly sourceImpID: string | null;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly isPinned: boolean;

  // the name the artifact's files go by on the backend
  readonly storageKey: string;
}

// An image this host does not hold, which an imp that a move brought with its whole disk still
// names: the imp records its name and digest, and is checked against its architecture.
export interface AbsentImage {
  readonly kind: 'absent';
  readonly name: string;
  readonly digest: string;
  readonly arch: GuestArch;
}

// The artifact of an image or a template, with no name: an imp holds the artifact it was cloned
// from after that artifact has lost its name.
export interface ImageArtifactRecord {
  readonly id: string;
  readonly kind: 'image' | 'template';
  readonly storageKey: string;
  readonly digest: string;
  readonly receivedDigest: string | null;
  readonly ref: string;
  readonly source: ImageSource;
  readonly arch: GuestArch;
  readonly sourceImpID: string | null;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly lastUsedAt: Date;
  readonly isPinned: boolean;
}

// what a check of a caller reads through
type GuardQueries = NonNullable<Parameters<LiveGuard>[0]>;

// The images of the host, as one connection of the database reads them and records their use
export interface ImageStore {
  readonly listImages: () => Promise<ImageRecord[]>;

  // the images that lost their last name, and that an imp with backup on was made from
  readonly listNamelessImages: () => Promise<ImageArtifactRecord[]>;
  readonly readImageByName: (name: string) => Promise<ImageRecord | undefined>;
  readonly readImageByAlias: (alias: string) => Promise<ImageRecord | undefined>;

  // the first name of an artifact that matches a digest, oldest first
  readonly readImageByDigest: (digests: readonly string[]) => Promise<ImageRecord | undefined>;
  readonly readImageArtifactByDigest: (
    digests: readonly string[],
  ) => Promise<ImageArtifactRecord | undefined>;

  // each name's aliases, sorted; a name with none has no entry
  readonly listImageAliases: (names: readonly string[]) => Promise<Map<string, string[]>>;
  readonly probeImageAlias: (name: string) => Promise<boolean>;

  // the imps that were made from an image of this name
  readonly countImpsUsingImage: (name: string) => Promise<number>;

  // each image name that an imp was made from
  readonly listUsedNames: () => Promise<readonly string[]>;

  // With `unused`, it lists that image alone, and only while nobody used it after `lastUsedAt`.
  readonly listEvictableImages: (
    unused?: Readonly<Pick<EvictableImage, 'id' | 'lastUsedAt'>>,
  ) => Promise<EvictableImage[]>;

  // a use moves the time forward only
  readonly updateImageUse: (
    column: 'id' | 'name',
    values: readonly string[],
    atMs: number,
  ) => Promise<void>;

  // records each image that an imp names as just used
  readonly updateImpImageUse: (atMs: number) => Promise<void>;
}

// the same in an open transaction, where the names, the aliases and the pins change too
export interface ImageWrites extends ImageStore {
  readonly queries: GuardQueries;

  // Points a name at files, and away from those that had it. A null ref keeps the name's own.
  readonly writeImageName: (
    filesID: string,
    name: string,
    detail: Readonly<{ ref: string | null; atMs: number }>,
  ) => Promise<void>;

  // leaves the name when it has moved to other files; the last name takes the pins with it
  readonly removeImageName: (filesID: string, name: string) => Promise<void>;

  // the ref of each name that the files have
  readonly listNameRefs: (filesID: string) => Promise<readonly string[]>;
  readonly writeImageAlias: (alias: string, name: string) => Promise<void>;

  // false when there is no such alias
  readonly removeImageAlias: (alias: string) => Promise<boolean>;
  readonly writeImagePin: (filesID: string, subject: string) => Promise<void>;

  // drops every pin of the files, or that of the one subject
  readonly removeImagePins: (filesID: string, subject: string | null) => Promise<void>;
}

// The same outside a transaction, where each call commits on its own. A transaction that ends in a
// refusal rolls back.
export interface ImageStorage extends ImageStore {
  readonly transact: <T>(work: (store: ImageWrites, atMs: number) => Promise<T>) => Promise<T>;
}

// what a backup keeps of an image, under one of its names
export type SavedImage = z.infer<typeof SavedImagesSchema>[number];

// runs `fire` once after the time, and returns the call that cancels it
export type StartTimer = (fire: () => void, durationMs: number) => () => void;

interface ImageHold<Holder extends string> {
  readonly holder: Holder;
}

export interface NewImage extends Pick<ImageRecord, 'name' | 'ref' | 'digest' | 'arch'> {
  readonly check?: (
    queries: GuardQueries,
    current: ImageRecord | undefined,
  ) => Promise<Refused | null>;
  readonly isBuilder?: boolean;

  // the imp whose disk the files are, for a template; null for one whose source nobody recorded
  readonly sourceImpID?: string | null;
}

export interface ImageMetadata extends Pick<NewImage, 'ref' | 'arch' | 'digest'> {
  readonly filesID: FilesID;
  readonly sourceImpID: string | null;
  readonly lastUsedAtMs: number;
}

// an open transaction that gives new files their name
export interface ImagePublishing<Holder extends string> extends ImageWrites {
  // The files of that kind which the holder keeps with no label; undefined when there are none.
  readonly readUnpublished: (
    files: Readonly<{ id: FilesID; holder: Holder; kind: ImageArtifactRecord['kind'] }>,
  ) => Promise<{ readonly isPublished: boolean } | undefined>;
  readonly writeMetadata: (image: ImageMetadata) => Promise<void>;

  // a capture waits for its name before it is hashed
  readonly allowSeal: (id: FilesID) => Promise<void>;
  readonly dropFiles: (hold: ImageHold<Holder>, id?: FilesID) => Promise<void>;
}

// The error of a host that lost the files of an image, which a caller can't put right
type BuildFilesMissingError = (message: string) => Error;

export interface ImageHoldsDeps<Holder extends string> {
  readonly openHolds: (feature: string) => { readonly buildHolder: (key: string) => Holder };

  // a transaction that ends in a refusal rolls back
  readonly transact: <T>(
    work: (store: ImagePublishing<Holder>, atMs: number) => Promise<T>,
  ) => Promise<T>;

  // whether the holder keeps files with no label
  readonly probeUnpublished: (holder: Holder) => Promise<boolean>;
  readonly buildFilesMissingError: BuildFilesMissingError;
}

export interface ImageHolds<Holder extends string> {
  readonly newHold: ImageHold<Holder>;
  readonly publishImage: (id: FilesID, image: NewImage) => Promise<ImageRecord | Refused>;

  // Lets go of files that get no name. A release that fails is logged and tried again later.
  readonly tryReleaseUnpublished: (id: FilesID) => Promise<boolean>;
  readonly afterImps: () => Promise<boolean>;
  readonly retryUnpublished: () => Promise<boolean>;
}

export interface ImageFileCheck {
  readonly probeImageFiles: (image: Readonly<ImageRecord>) => Promise<boolean>;

  // throws when the host lost the files
  readonly requireImageFiles: (image: Readonly<ImageRecord>) => Promise<void>;
  readonly runFileCheck: () => Promise<void>;

  // Answers from the last check. Anyone may read the host's health, so a warning names no image.
  readonly listWarnings: () => readonly { readonly code: string; readonly message: string }[];
}

export interface Images extends ImageFileCheck {
  readonly listImages: () => Promise<ImageRecord[]>;
  readonly readImage: (name: string) => Promise<ImageRecord | undefined>;

  // Refuses a name that impd, an alias or the other kind of image has. Check it before the work
  // that makes the image begins; publishing checks it again.
  readonly checkNewName: (name: string, source: ImageRecord['source']) => Promise<Refused | null>;
  readonly removeImage: (name: string, guard?: LiveGuard) => Promise<Refused | null>;

  // records the image's use as it reads it, so an eviction keeps it for the call that follows
  readonly resolveImage: (name?: string) => Promise<ImageRecord | Refused>;

  // reads the image and records no use: the create that follows records it in the transaction
  // that checks its caller, so a refused create leaves the image as it was
  readonly resolveCallerImage: (name?: string) => Promise<ImageRecord | Refused>;

  readonly updateImageAlias: (
    alias: string,
    image: string,
    create?: boolean,
    guard?: LiveGuard,
  ) => Promise<ImageRecord | Refused>;
  readonly removeImageAlias: (alias: string, guard?: LiveGuard) => Promise<Refused | null>;

  // each image name's aliases, sorted; an image with none has no entry
  readonly listImageAliases: (
    names: readonly string[],
  ) => Promise<ReadonlyMap<string, readonly string[]>>;

  readonly findDefaultImage: () => Promise<ImageRecord | undefined>;

  // `subject` names the caller in the pin's holder; an unpin drops every pin of the image
  readonly updateImagePin: (
    name: string,
    pin: Readonly<{ isPinned: boolean; subject: string }>,
    refPrefix: string | null,
    guard?: LiveGuard,
  ) => Promise<ImageRecord | Refused>;

  readonly runImageEviction: () => Promise<void>;
}

export interface EvictionMarks {
  readonly highPercent: number;
  readonly lowPercent: number;
}

// An image that nothing but its names holds, none of them with an alias. Eviction drops the names.
export interface EvictableImage {
  readonly id: string;
  readonly names: readonly string[];
  readonly sizeBytes: number;
  readonly lastUsedAt: number;
}

export interface DiskRoom {
  readonly usedBytes: number;
  readonly availableBytes: number;
}

interface GuestRun {
  readonly exitCode: number;
  readonly stdout: string;

  readonly stderr: string;
}

interface GuestRunOptions {
  readonly stdinPath?: string;

  readonly onStdout?: (chunk: Uint8Array) => Promise<void>;

  readonly onStderr?: (chunk: Uint8Array) => void;

  readonly timeoutMs?: number;
  readonly signal: AbortSignal;
}

// runs a command in the builder, and waits for its exit
export type GuestExec = (argv: readonly string[], options: GuestRunOptions) => Promise<GuestRun>;

// runs a command where the docker engine is
export type EngineRun = (argv: readonly string[], signal: AbortSignal) => Promise<GuestRun>;

interface BuilderRequest {
  readonly signal: AbortSignal;
  readonly imageName: string;
}

// the imp that one build runs in, which no caller sees
export interface NewBuilder {
  readonly name: string;
  readonly image: string;
  readonly signal: AbortSignal;
  readonly readInput: () => Promise<BuilderInput | Refused>;
}

export interface BuilderInput {
  readonly id: string;
  readonly name: string;
  readonly image: ImageRecord;
  readonly memoryMib: number;
  readonly maxMemoryMib: number | undefined;
  readonly diskMib: number;
  readonly policy: { readonly mode: 'public'; readonly allow: [] };
  readonly claim: Claim;
  readonly priorityName: string;
}

export interface GuestExecRequest {
  readonly argv: readonly string[];
  readonly tty: boolean;
  readonly user: string;
}

type GuestExecEvent =
  | { readonly type: 'stdout' | 'stderr'; readonly data: Uint8Array }
  | { readonly type: 'exit'; readonly code: number; readonly signal: number }
  | { readonly type: 'detached' };

export interface GuestExecStream {
  readonly writeStdin: (data: Uint8Array) => void;
  readonly stdinDrained: () => Promise<void>;
  readonly closeStdin: () => void;
  readonly sendSignal: (signal: number) => void;
  readonly events: () => AsyncIterable<GuestExecEvent>;
  readonly close: () => void;
}

export interface BuilderExecBackend {
  readonly openBuilderExec: (
    imp: Readonly<{ id: string; name: string; project: string | null }>,
    request: GuestExecRequest,
    token: ClaimToken,
  ) => Promise<GuestExecStream>;
}

export interface Builders {
  readonly withBuilder: <T>(
    request: Readonly<BuilderRequest>,
    run: (exec: GuestExec, name: string) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
}

export interface BuilderTestRegistry {
  readonly name: string;
  readonly address: string;
  readonly port: number;

  // Called for each builder, so the registry's certificate may change while impd runs.
  readonly readCA: () => Promise<string>;
}

// refuses a caller who may not add the image that it asked for under that name
export type CheckImageAdd = (
  live: LiveCredential,
  image: Readonly<{ name: string; ref: string }>,
) => Refused | null;

// refuses a caller who may not pin the image, and returns the ref prefix that limits the rest
export type CheckImagePin = (
  live: LiveCredential,
  image: Readonly<{ name: string; ref: string }>,
) => { readonly refPrefix: string | null } | Refused;

export interface ImagesDeps {
  readonly config: {
    readonly defaultImage: string;
    readonly guestArch: GuestArch;

    // null: eviction is off
    readonly imageEviction: EvictionMarks | null;
  };
  readonly store: ImageStorage;
  readonly storage: {
    readonly readUsage: () => Promise<DiskRoom>;
    readonly readPartState: (
      storageKey: string,
      part: 'disk',
    ) => Promise<'present' | 'missing' | 'unreadable'>;
  };

  // removes the files that nothing holds, and waits for the pass to end
  readonly readRetention: () => () => Promise<void>;
  readonly checkPin: CheckImagePin;
  readonly buildFilesMissingError: BuildFilesMissingError;
  readonly clock: Pick<Clock, 'now'>;
  readonly log: Log;
}
