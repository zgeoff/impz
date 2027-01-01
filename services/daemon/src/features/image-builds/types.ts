import type { Image, ImageBuildPhase, ImageOpEvent } from '@impz/api';
import type { BuildOutput, Caller } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { Log } from '../../core/tables/types';

// whose rights a build runs on; they are read again as the image gets its name
export type BuildCaller = Caller['principal'];

interface GuestRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface GuestRunOptions {
  readonly stdinPath?: string;
  readonly onStderr?: (chunk: Uint8Array) => void;
  readonly signal: AbortSignal;
}

// runs a command in the helper, and waits for its exit
export type GuestExec = (argv: readonly string[], options: GuestRunOptions) => Promise<GuestRun>;

// what Docker in the helper says about an image it holds
export interface PinInspect {
  readonly Id: string;
  readonly RepoDigests: readonly string[] | null;
  readonly Os: string;
  readonly Architecture: string;
  readonly OnBuild: readonly unknown[] | null;
}

// an image that a Dockerfile names, and the digest that the build uses for it
export interface Pin {
  readonly use: string;
  readonly ref: string;
  readonly pin: string;
}

// how the images service reads and judges an image from a registry, for a pull as for a build
export interface ImageRules {
  readonly readPlatform: (exec: GuestExec, signal: AbortSignal) => Promise<string>;
  readonly readInspect: (
    exec: GuestExec,
    ref: string,
    signal: AbortSignal,
  ) => Promise<PinInspect | null>;

  // why impd pulls nothing from the reference's registry, or null
  readonly checkRegistry: (ref: string) => string | null;

  // the same for every spelling of one image
  readonly formatKey: (ref: string) => string;
  readonly checkPlatform: (
    subject: string,
    inspect: Readonly<PinInspect>,
    platform: string,
  ) => Refused | null;
  readonly pickRepoDigest: (ref: string, repoDigests: readonly string[]) => string | null;
  readonly formatFailure: (output: string) => string;

  // runs a docker pull, again while it fails to copy a blob, and gives the last pull's result
  readonly runPull: (
    exec: GuestExec,
    argv: readonly string[],
    signal: AbortSignal,
  ) => Promise<GuestRun>;
}

interface NewImage {
  readonly name: string;
  readonly ref: string;
  readonly by: BuildCaller;
}

export interface Helper {
  readonly name: string;
  readonly exec: GuestExec;

  // Exports the built image and names it, in one call, so nothing is left of an image that got no
  // name.
  readonly writeImage: (image: Readonly<NewImage>, signal: AbortSignal) => Promise<Image | Refused>;
}

interface HelperRequest {
  readonly imageName: string;
  readonly by: BuildCaller;
  readonly signal: AbortSignal;
}

interface BuildImages {
  // the tag that a build leaves on its image in the helper, for the export to read
  readonly buildTag: string;

  // refuses a caller who no longer manages the host, and a name that the image can't get
  readonly checkImage: (image: Pick<NewImage, 'name' | 'by'>) => Promise<Refused | null>;

  // The helper is gone once this returns. The signal ends it at any point, also while it boots.
  readonly withHelper: <T>(
    request: Readonly<HelperRequest>,
    work: (helper: Helper) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
}

// keeps that much of the disk free of other work until the work ends
type WithRoom = <T>(bytes: number, work: () => Promise<T>) => Promise<T | Refused>;

export interface BuildRequest {
  readonly name: string;
  readonly dockerfile: string | undefined;
  readonly by: BuildCaller;
}

export interface BuildReport {
  readonly setPhase: (phase: ImageBuildPhase) => void;
  readonly output: BuildOutput;
}

export interface HelperReport extends BuildReport {
  readonly setBuilder: (name: string) => void;
  readonly signal: AbortSignal;
}

interface StreamOptions {
  readonly firstPhase: ImageBuildPhase;
  readonly signal: AbortSignal;
  readonly logs: boolean;
  readonly record: (failure: unknown) => void;
}

type StreamBuild = (
  build: (signal: AbortSignal, report: BuildReport) => Promise<Image | Refused>,
  options: Readonly<StreamOptions>,
) => AsyncGenerator<ImageOpEvent, Refused | undefined>;

interface AuditedBuild {
  readonly caller: BuildCaller;

  // null for a build whose input names its image
  readonly imageName: string | null;
  readonly startedAtMs: number;
}

interface BuildSettings {
  // where uploads wait
  readonly uploadFolder: string;
  readonly maxContextBytes: number;
}

export interface ImageBuildDeps {
  readonly images: BuildImages;
  readonly rules: ImageRules;
  readonly withRoom: WithRoom;
  readonly settings: BuildSettings;
  readonly streamBuild: StreamBuild;

  // FORBIDDEN for a caller who may not manage the host
  readonly checkHost: (caller: Readonly<Caller>) => Promise<Refused | null>;

  // The call that started a stream has answered before the build ends, so the build records itself.
  readonly recordBuild: (build: Readonly<AuditedBuild>, failure: unknown) => void;

  // a refusal as the API answers it, for a route
  readonly formatRefusal: (refused: Refused) => Response;
  readonly nowMs: () => number;
  readonly startTimer: (fire: () => void, durationMs: number) => () => void;
  readonly log: Log;
}
