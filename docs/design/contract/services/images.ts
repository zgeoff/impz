import type { HostPart } from '@impz/daemon/host/core/host-part';
import type { WritableImp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { OpenTables } from '@impz/daemon/host/core/tables';
import type { FilesID, Log, Stop, Trx } from '@impz/daemon/host/core/types';
import type { ApiPart } from '../api/api-part';
import type { Core } from '../core/core';
import type { Feature } from '../core/feature';
import type { Files, Hold } from '../core/files';
import type { OpenGuest } from '../core/held';
import type { Imps } from '../core/imps';
import type { PartValue } from '../core/part';
import type { Image, ImageCheck } from './types';

export interface NewImage extends Pick<Image, 'kind' | 'ref' | 'digest' | 'arch' | 'sourceImp'> {
  readonly name: string;
  readonly by: ImageCheck | 'impd';
}

export interface HelperRequest {
  // the image being made: its name takes the place in the memory queue
  readonly image: string;

  // the client left, or impd stops
  readonly signal: Stop;
}

interface HelperRunOptions {
  readonly stdinPath?: string;
  readonly onStderr?: (chunk: Uint8Array) => void;
  readonly signal: Stop;
}

interface HelperRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Helper {
  readonly name: string;

  // runs a command in the helper, and waits for its exit
  readonly exec: (argv: readonly string[], options: HelperRunOptions) => Promise<HelperRun>;

  // exports the image that a build left in the helper, and publishes it
  readonly writeImage: (
    image: Pick<NewImage, 'name' | 'ref' | 'by'>,
    signal: Stop,
  ) => Promise<Image | Refused>;
}

// an imp that lives as long as the work, and that only the work can reach
export type WithHelper = <T>(
  request: HelperRequest,
  work: (helper: Helper) => Promise<T | Refused>,
) => Promise<T | Refused>;

export interface Images extends Feature, ApiPart {
  // null is the default image. Reads only.
  readonly findImage: (name: string | null, trx?: Trx) => Promise<Image | Refused>;

  // For createImp's "also": a create that succeeds is a use of its image. NOT_FOUND when an eviction
  // took the image since it was found.
  readonly recordUse: (trx: Trx, imp: WritableImp) => Promise<Refused | null>;

  // whoever makes the files of an image makes them under this hold, then publishes them
  readonly newHold: Hold;
  readonly publishImage: (files: FilesID, image: NewImage) => Promise<Image | Refused>;
  readonly withHelper: WithHelper;

  // the default image is there, or could not be had
  readonly isReady: () => boolean;

  // every rule that publishImage has for the name and the caller, ahead of long work
  readonly checkImage: (
    image: Pick<NewImage, 'kind' | 'name' | 'by'> & { readonly ref: string | null },
  ) => Promise<Refused | null>;

  // Images and templates, for a backup of the whole host. A digest that is here already gains the
  // name, and its disk isn't fetched.
  readonly hostPart: HostPart;
}

// adapter: one image from a registry, written as a disk by the host itself
export type FetchBuilder = (
  to: string,
  growRoom: (bytes: number) => Promise<void>,
  signal: Stop,
) => Promise<Pick<Image, 'ref' | 'digest' | 'arch'>>;

export interface PulledImage extends Pick<Image, 'ref' | 'digest' | 'arch'> {
  readonly rootfs: ReadableStream<Uint8Array>;
}

export interface ImageAdapters {
  readonly fetchBuilder: FetchBuilder;

  // pulls and exports with Docker in a helper's guest
  readonly pullInGuest: (guest: OpenGuest, ref: string, signal: Stop) => Promise<PulledImage>;

  // writes a tar as a disk, and asks for room as it grows
  readonly writeDisk: (
    tar: ReadableStream<Uint8Array>,
    to: string,
    growRoom: (bytes: number) => Promise<void>,
  ) => Promise<void>;
}

export interface EvictionMarks {
  readonly highPercent: number;
  readonly lowPercent: number;
}

export interface ImageSettings {
  readonly defaultImage: string | null;
  readonly arch: string;

  // null: eviction is off
  readonly eviction: EvictionMarks | null;
}

export interface ImagesDeps {
  readonly imps: Pick<Imps, 'listImps' | 'createImp' | 'openGuest' | 'withImp' | 'tryWithImp'>;
  readonly files: Files;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly openHolds: Core['openHolds'];
  readonly openClaims: Core['openClaims'];
  readonly adapters: ImageAdapters;
  readonly settings: ImageSettings;
  readonly nowMs: () => number;
  readonly log: Log;

  // from network policy: "public" and no private network
  readonly helperNetwork: PartValue;
}
