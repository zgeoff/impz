import type { publicParts } from '@impz/api';
import type { RegisteredPart } from '../api/registered-part';
import type { ApiPart } from '../api/types';
import type { Holder } from '../core/files/types';
import type { StartHooks } from '../core/life/hooks/types';
import type { StopHooks, StopPart } from '../core/life/stop/types';
import type { FilesID } from '../core/tables/types';
import type { HeldRecord } from '../core/turns/types';
import type { OpenImpGuest } from '../core/uses/create-guest-opener';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ImpRecord } from '../platform/db/list-imps';
import type { TailscaleStatus } from '../services/access/auth/tailscale-status';
import type { Builders } from '../services/images/types';
import type { ExecBackend } from '../services/programs/types';
import type { ForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import type { ImpPaths } from '../vm/storage/build-imp-paths';
import type { ImageHolds, ImageService, ImageServiceDeps } from './create-image-service';
import type { createImpdFiles } from './create-impd-files';
import type { ImpdFirewall } from './create-impd-firewall';
import type { ImpdHost } from './create-impd-host';
import type { ImpdStorage } from './create-impd-storage';
import type { ImpdAccess } from './load-impd-access';
import type { ImpdHost as ThisHost } from './load-impd-host';
import type { openImpdTables } from './open-impd-tables';
import type { WiredCore } from './wire-core';

// opens the guest of any imp, and finds the files that say what its agent can do
export interface GuestRuntime {
  readonly openGuest: OpenImpGuest;
  readonly findPaths: (id: string) => ImpPaths;
}

interface ProgramRuntime extends GuestRuntime {
  // runs the work on the imp's turn
  readonly withImp: <Result>(
    target: CheckedTarget,
    work: (imp: ImpRecord) => Promise<Result>,
    options: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<Result>;
}

export interface CommandDrivers {
  readonly programRuntime: ProgramRuntime;
  readonly agent?: Partial<ExecBackend> | undefined;
}

export interface PartTurns {
  readonly withImp: <T>(
    target: CheckedTarget,
    work: (held: HeldRecord) => Promise<T>,
  ) => Promise<T>;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

export type ImpdTables = Awaited<ReturnType<typeof openImpdTables>>;

type ImagePublishing = Pick<ImageHolds<Holder>, 'newHold' | 'publishImage'>;

export interface ImpdImages {
  readonly images: ImageService;
  readonly imagesPart: Pick<Part, 'afterImps' | 'loops' | 'listWarnings'>;
  readonly imagePublishing: ImagePublishing;

  // the same for the copy of an imp's disk; files that get no name go at once
  readonly templateImages: ImagePublishing & {
    readonly dropFiles: (id: FilesID) => Promise<void>;
  };
  readonly writeImageArtifact: ImageServiceDeps['writeArtifact'];
  readonly imageLoops: readonly Loop[];

  // null until the helpers that an older run of impd left are gone
  readonly readBuilders: () => Builders | null;
  readonly setBuilders: (builders: Builders) => void;
}

// what every part is made from
export interface PartCore extends ImpdTables, CommandDrivers {
  readonly turns: PartTurns;

  // aborts when impd stops
  readonly stopping: AbortSignal;
}

// work that runs again and again, each time one interval after the last run ends
export interface Loop {
  readonly name: string;
  readonly everyMs: number;
  readonly run: () => Promise<void>;
}

export interface Part extends ApiPart, Omit<StopPart, 'hooks'> {
  readonly hooks?: Partial<StopHooks> & StartHooks;
  readonly beforeImps?: () => Promise<void>;
  readonly afterImps?: () => Promise<void>;
  readonly open?: () => Promise<(() => Promise<void>) | undefined>;
  readonly loops?: readonly Loop[];
}

export type Registered = RegisteredPart<typeof publicParts, Part>;

export interface PartSources {
  // "none" for an impd that answers the calls on imps and runs nothing else
  readonly selection: 'none' | undefined;
  readonly self: ThisHost;
  readonly host: ImpdHost['host'];
  readonly tables: ImpdTables;
  readonly core: WiredCore;
  readonly storage: ImpdStorage;
  readonly saved: Awaited<ReturnType<typeof createImpdFiles>>;
  readonly images: ImpdImages;
  readonly firewall: ImpdFirewall;
  readonly access: ImpdAccess;
  readonly peers: ForwardedPeers;
  readonly readTailscale: () => Promise<TailscaleStatus>;

  // null while impd exports no telemetry
  readonly flushSpans: (() => Promise<void>) | null;
  readonly stopping: AbortSignal;
  readonly isReady: () => boolean;
}

export interface ImpdShutdown {
  readonly signal: AbortSignal;
  readonly sleepImps: boolean;
}
