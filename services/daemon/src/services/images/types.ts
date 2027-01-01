import type { GuestArch } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type * as z from 'zod';
import type { LiveCredential, LiveGuard } from '../../api/types';
import type { FilesID, Log } from '../../core/tables/types';
import type { Claim, ClaimToken } from '../../core/write-imp/claim';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { JoinedTransaction } from '../../platform/db/with-imp-transaction';
import type { SavedImagesSchema } from './saved-images-schema';
import type { ImageRecord } from './storage/image-record';

// what a backup keeps of an image, under one of its names
export type SavedImage = z.infer<typeof SavedImagesSchema>[number];

// runs `fire` once after the time, and returns the call that cancels it
export type StartTimer = (fire: () => void, durationMs: number) => () => void;

interface ImageHold<Holder extends string> {
  readonly holder: Holder;
}

export interface NewImage extends Pick<ImageRecord, 'name' | 'ref' | 'digest' | 'arch'> {
  readonly check?: (db: ImpQueries, current: ImageRecord | undefined) => Promise<void>;
  readonly isBuilder?: boolean;

  // the imp whose disk the files are, for a template; null for one whose source nobody recorded
  readonly sourceImpID?: string | null;
}

export interface ImageHoldsDeps<Holder extends string> {
  readonly openHolds: (feature: string) => { readonly buildHolder: (key: string) => Holder };
  readonly dropFiles: (
    joined: JoinedTransaction,
    hold: ImageHold<Holder>,
    id?: FilesID,
  ) => Promise<void>;
  readonly writeMetadata: (
    joined: JoinedTransaction,
    row: Readonly<
      Pick<NewImage, 'ref' | 'arch' | 'digest'> & {
        files_id: FilesID;
        received_digest: null;
        source_imp_id: string | null;
        last_used_at: number;
      }
    >,
  ) => Promise<void>;
}

export interface ImageHolds<Holder extends string> {
  readonly newHold: ImageHold<Holder>;
  readonly publishImage: (id: FilesID, image: NewImage) => Promise<ImageRecord>;

  // Lets go of files that get no name. A release that fails is logged and tried again later.
  readonly tryReleaseUnpublished: (id: FilesID) => Promise<boolean>;
  readonly afterImps: () => Promise<boolean>;
  readonly retryUnpublished: () => Promise<boolean>;
}

export interface ImageFileCheck {
  readonly probeImageFiles: (image: Readonly<ImageRecord>) => Promise<boolean>;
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
  readonly requireNewName: (name: string, source: ImageRecord['source']) => Promise<string>;
  readonly removeImage: (name: string, guard?: LiveGuard) => Promise<void>;

  // records the image's use as it reads it, so an eviction keeps it for the call that follows
  readonly resolveImage: (name?: string) => Promise<ImageRecord>;

  // reads the image and records no use: the create that follows records it in the transaction
  // that checks its caller, so a refused create leaves the image as it was
  readonly resolveCallerImage: (name?: string) => Promise<ImageRecord>;

  readonly updateImageAlias: (
    alias: string,
    image: string,
    create?: boolean,
    guard?: LiveGuard,
  ) => Promise<ImageRecord>;
  readonly removeImageAlias: (alias: string, guard?: LiveGuard) => Promise<void>;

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
  ) => Promise<ImageRecord>;

  readonly runImageEviction: () => Promise<void>;
  readonly openImageHolds: <Holder extends string>(
    deps: Readonly<ImageHoldsDeps<Holder>>,
  ) => ImageHolds<Holder>;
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
  readonly readInput: () => Promise<{
    readonly id: string;
    readonly name: string;
    readonly image: ImageRecord;
    readonly memoryMib: number;
    readonly maxMemoryMib: number | undefined;
    readonly diskMib: number;
    readonly policy: { readonly mode: 'public'; readonly allow: [] };
    readonly claim: Claim;
    readonly priorityName: string;
  }>;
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
    run: (exec: GuestExec, name: string) => Promise<T>,
  ) => Promise<T>;
}

export interface BuilderTestRegistry {
  readonly name: string;
  readonly address: string;
  readonly port: number;

  // Called for each builder, so the registry's certificate may change while impd runs.
  readonly readCA: () => Promise<string>;
}

// refuses a caller who may not add the image that it asked for under that name
export type RequireImageAdd = (
  live: LiveCredential,
  image: Readonly<{ name: string; ref: string }>,
) => void;

// refuses a caller who may not pin the image, and returns the ref prefix that limits the rest
export type RequireImagePin = (
  live: LiveCredential,
  image: Readonly<{ name: string; ref: string }>,
) => string | null;

export interface ImagesDeps {
  readonly config: {
    readonly defaultImage: string;
    readonly guestArch: GuestArch;

    // null: eviction is off
    readonly imageEviction: EvictionMarks | null;
  };
  readonly db: ImpDatabase;
  readonly storage: {
    readonly readUsage: () => Promise<DiskRoom>;
    readonly readPartState: (
      storageKey: string,
      part: 'disk',
    ) => Promise<'present' | 'missing' | 'unreadable'>;
  };

  // removes the files that nothing holds, and waits for the pass to end
  readonly readRetention: () => () => Promise<void>;
  readonly requirePin: RequireImagePin;
  readonly clock: Pick<Clock, 'now'>;
  readonly log: Log;
}
