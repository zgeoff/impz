import { mkdirSync } from 'node:fs';
import { BUILD_CONTEXT_PATH, BuildContextErrorSchema, BuildContextUploadSchema } from '@impz/api';
import type { ImageBuildRun, ImageOpEvent } from '@impz/api';
import { ImageOpEventSchema } from '@impz/api/public';
import { runCommand, runStreamed } from '@impz/process-bun';
import { systemClock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { HostCall } from '../../api/types';
import type { Config } from '../../config';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { createImageBuilds } from '../../features/image-builds/create-image-builds';
import { createImageBuildDeps } from '../../impd/create-image-build-deps';
import { createImageService } from '../../impd/create-image-service';
import type { ImageService, ImageServiceDeps } from '../../impd/create-image-service';
import type { Principal } from '../../platform/caller/types';
import { readImageByName } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/image-record';
import { ImpdError } from '../../platform/errors/impd-error';
import { startRealTimer } from '../../platform/process/start-real-timer';
import { createTarStarter } from '../../services/images/rootfs/create-tar-starter';
import { buildUploadsDir } from '../../vm/storage/build-imp-paths';
import { countTreeBytes } from '../../vm/storage/count-tree-bytes';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import { buildMockPrincipal } from '../identity/build-mock-principal';

type HostTool = 'runCommand' | 'runStreamed' | 'startTar' | 'startTimer' | 'countTreeBytes';

// the host's own tools stand in for each one that a test leaves out
interface TestImageBuildDeps
  extends Omit<ImageServiceDeps, HostTool>, Partial<Pick<ImageServiceDeps, HostTool>> {
  readonly config: Config;
  readonly diskBudget: Pick<DiskBudget, 'withRoom' | 'withGrowingRoom'>;

  // whose build it is; a manager of the host whose credential never ends, when left out
  readonly principal?: Principal;
}

interface BuildCallOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: ImageOpEvent) => void;
}

export interface TestImageBuilds extends ImageService {
  // builds a folder of the host, and waits for the image
  readonly runImageBuild: (
    contextDir: string,
    name: string,
    dockerfile?: string,
    options?: BuildCallOptions,
  ) => Promise<ImageRecord>;

  // builds a folder of the host as a stream
  readonly streamImageBuild: (
    contextDir: string,
    name: string,
    options: BuildCallOptions,
  ) => Promise<ImageRecord>;

  // uploads a tar, and builds it as a stream
  readonly runContextBuild: (
    tarPath: string,
    name: string,
    dockerfile: string | undefined,
    options: BuildCallOptions,
  ) => Promise<ImageRecord>;
  readonly listBuildRuns: () => Promise<readonly ImageBuildRun[]>;
}

// The images service and the image builds as impd wires them, with no impd around them. A refusal
// of a build rejects with its code.
export function createTestImageBuilds(deps: Readonly<TestImageBuildDeps>): TestImageBuilds {
  const service: ImageServiceDeps = {
    runCommand,
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    ...deps,
  };

  const images = createImageService(service);
  const principal = deps.principal ?? buildMockPrincipal({ revokedBy: [] });

  mkdirSync(buildUploadsDir(deps.config.dataDir), { recursive: true });

  const builds = createImageBuilds(
    createImageBuildDeps(
      deps.config,
      { clock: deps.clock ?? systemClock, buildUploadTimer: service.startTimer },
      {
        db: deps.db,
        images,
        diskBudget: deps.diskBudget,
        readBuilders: deps.readBuilders,
        audit: { record: () => {} },
      },
    ),
  );

  const procedures = builds.procedures.images;

  const readBuilt = async (name: string): Promise<ImageRecord> => {
    const image = await readImageByName(deps.db, name);

    invariant(image, 'A build that ends well leaves its image.');

    return image;
  };

  const runStream = async (
    input: Parameters<typeof procedures.buildStream>[0],
    name: string,
    options: Readonly<BuildCallOptions>,
  ): Promise<ImageRecord> => {
    const events = await procedures.buildStream(input, buildHostCall(principal, options.signal));

    requireNoRefusal(events);

    for (;;) {
      const next = await events.next();

      if (next.done === true) {
        requireNoRefusal(next.value);

        return readBuilt(name);
      }

      options.onEvent?.(ImageOpEventSchema.parse(next.value));
    }
  };

  const sendContext = async (
    tarPath: string,
    query: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<string> => {
    const [route] = builds.routes ?? [];

    invariant(route !== undefined && 'handle' in route && route.requiresCaller === true);

    const body = await Bun.file(tarPath).bytes();

    const response = await route.handle(
      new Request(
        `http://impd.test${BUILD_CONTEXT_PATH}?${new URLSearchParams(query).toString()}`,
        {
          method: 'POST',
          headers: { 'content-length': String(body.byteLength) },
          body,
        },
      ),
      { principal, ended: signal },
    );

    const answer: unknown = await response.json();

    if (!response.ok) {
      const { code, ...failure } = BuildContextErrorSchema.parse(answer);

      throw new ImpdError(code, failure);
    }

    return BuildContextUploadSchema.parse(answer).id;
  };

  return {
    ...images,
    runImageBuild: async (contextDir, name, dockerfile, options = {}) => {
      const answer = await procedures.build(
        { contextDir, name, dockerfile },
        buildHostCall(principal, options.signal),
      );

      requireNoRefusal(answer);

      return readBuilt(name);
    },
    runContextBuild: async (tarPath, name, dockerfile, options) => {
      const signal = options.signal ?? new AbortController().signal;

      const upload = await sendContext(
        tarPath,
        { name, ...(dockerfile !== undefined && { dockerfile }) },
        signal,
      );

      return runStream({ upload, logs: true }, name, { ...options, signal });
    },
    streamImageBuild: (contextDir, name, options) =>
      runStream({ contextDir, name, logs: true }, name, options),
    listBuildRuns: async () => {
      const runs = await procedures.builds(undefined, buildHostCall(principal));

      requireNoRefusal(runs);

      return runs;
    },
  };
}

function buildHostCall(
  principal: Principal,
  signal: AbortSignal = new AbortController().signal,
): HostCall {
  const caller = {
    principal,
    ended: signal,
    access: {
      decideImp: refuseDecision,
      canSee: refuseDecision,
      isHostReader: refuseDecision,
      isHostManager: refuseDecision,
    },
  };

  return {
    caller,
    holder: 'test',
    signal,
    by: () => Promise.resolve(null),
    readCaller: () => Promise.resolve({ caller, nowMs: 0 }),
    recordImp: () => {},
    showImp: () => Promise.reject(new Error('An image build shows no imp.')),
    answer: () => Promise.reject(new Error('An image build answers with no operation.')),
  };
}

function refuseDecision(): never {
  throw new Error('An image build reads the caller’s rights again, and trusts no decision.');
}

function requireNoRefusal<T>(answer: T): asserts answer is Exclude<T, Refused> {
  if (isRefused(answer)) {
    throw new ImpdError(answer.code, { message: answer.message, data: answer.data });
  }
}
