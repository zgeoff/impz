import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { ignoreRejection, systemClock, toSettledResult } from '@zgeoff/std';
import { checkStoredClaim } from '../../../core/claims/check-stored-claim';
import { ImpClaimError } from '../../../core/claims/imp-claim-error';
import { toCreateParams } from '../../../core/create/to-create-params';
import type { RunCreateRequest } from '../../../core/create/types';
import type { Claim, ClaimToken, OpenClaims } from '../../../core/write-imp/claim';
import type { ImageRecord } from '../../../platform/db/image-record';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { isInventoryBuilder } from '../../../platform/db/to-imp-claim';
import { isImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import type { StartTimer } from '../../../platform/process/start-timer';
import { AgentWaitError } from '../../../vm/agent-client/agent-wait-error';
import type { AgentExecRequest, ExecStream } from '../../../vm/agent-client/exec-stream';
import { BUILDER_IMAGE } from '../constants';
import type { BuilderTestRegistry, Builders, GuestExec, Images } from '../types';
import { createGuestExec } from './create-guest-exec';

const REMOVE_RETRY_MS = 30_000;

interface BuilderImp {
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

interface BuilderImps {
  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<void>;
  readonly openBuilderExec: (
    imp: Pick<ImpRecord, 'id' | 'name' | 'project'>,
    request: AgentExecRequest,
    token: ClaimToken,
  ) => Promise<ExecStream>;
}

export interface BuildersDeps {
  readonly config: {
    readonly build: {
      readonly memoryMib: number;
      readonly maxMemoryMib: number | null;
      readonly diskBytes: number;
    };
  };
  readonly db: ImpDatabase;
  readonly imps: BuilderImps;
  readonly creates: {
    readonly runCreate: (request: RunCreateRequest<BuilderImp>) => Promise<unknown>;
  };
  readonly images: Pick<Images, 'resolveImage'>;

  readonly ensureImage: (signal: AbortSignal) => Promise<void>;

  readonly testRegistry?: BuilderTestRegistry | null;

  readonly startTimer?: StartTimer;
  readonly stopping?: AbortSignal;
  readonly openClaims: OpenClaims;

  readonly clock?: Pick<Clock, 'now' | 'sleep'>;

  readonly pickBuilderName?: () => string;
}

type RemovalOutcome = 'removed' | 'stale' | 'retry';

type BuilderOwner = Builders & {
  readonly readRemovalToken: (imp: ImpRecord) => ClaimToken | undefined;
};

/* @internal */
export function createBuilders(deps: BuildersDeps): BuilderOwner {
  const startTimer: StartTimer =
    deps.startTimer ?? ((fire, durationMs) => startRealTimer(fire, durationMs, { isUnref: true }));

  const clock = deps.clock ?? systemClock;
  const pickBuilderName = deps.pickBuilderName ?? pickRandomBuilderName;
  const logger = getImpdLogger('image');

  const retrying = new Set<string>();

  const removeOnce = async (
    id: string,
    name: string,
    token: ClaimToken,
  ): Promise<RemovalOutcome> => {
    try {
      await deps.imps.destroyImpId(id, token);

      return 'removed';
    } catch (error) {
      const isStale = await probeStaleClaim(deps.db, id, token, error);

      if (isStale) {
        return 'stale';
      }

      if (deps.stopping?.aborted !== true) {
        logger
          .with({ imp: name })
          .error(
            'image build: the builder survives its removal, tried again every {retryS} s: {error}',
            {
              retryS: REMOVE_RETRY_MS / 1000,
              error: getErrorMessage(error),
            },
          );
      }

      return 'retry';
    }
  };

  const removeLater = (id: string, name: string, token: ClaimToken): void => {
    const key = JSON.stringify([id, token]);

    if (retrying.has(key)) {
      return;
    }

    retrying.add(key);

    const tryAgain = async () => {
      if (deps.stopping?.aborted === true) {
        retrying.delete(key);

        return;
      }

      const outcome = await removeOnce(id, name, token);

      if (outcome === 'retry') {
        scheduleRetry();

        return;
      }

      retrying.delete(key);

      const message =
        outcome === 'removed'
          ? 'image build: removed the builder'
          : 'image build: stopped retrying removal after the builder claim ended or changed';

      logger.with({ imp: name }).info(message);
    };

    const scheduleRetry = () => {
      if (deps.stopping?.aborted === true) {
        retrying.delete(key);

        return;
      }

      startTimer(() => {
        ignoreRejection(tryAgain(), 'removeOnce logs the failure, and the timer tries again');
      }, REMOVE_RETRY_MS);
    };

    scheduleRetry();
  };

  const removeBuilder = async (id: string, name: string, token: ClaimToken): Promise<void> => {
    const outcome = await removeOnce(id, name, token);

    if (outcome === 'retry') {
      removeLater(id, name, token);
    }
  };

  const claims = deps.openClaims({
    feature: 'images',
    recover: (imp, key) => {
      logger.with({ imp: imp.name }).info('removing a builder that a stopped impd left');

      return removeBuilder(imp.id, imp.name, claims.buildToken(key));
    },
  });

  return {
    readRemovalToken: (imp) =>
      isInventoryBuilder(imp) ? claims.buildToken(`builder/${imp.id}`) : undefined,
    withBuilder: async (builderRequest, run) => {
      const signal = builderRequest.signal;

      await deps.ensureImage(signal);

      signal.throwIfAborted();

      const id = Bun.randomUUIDv7();
      const name = pickBuilderName();
      const started = clock.now();
      const key = `builder/${id}`;
      const token = claims.buildToken(key);

      try {
        await deps.creates.runCreate({
          params: toCreateParams({ name, image: BUILDER_IMAGE }),
          principal: null,
          signal,
          readInput: async () => ({
            id,
            name,
            image: await deps.images.resolveImage(BUILDER_IMAGE),
            memoryMib: deps.config.build.memoryMib,
            maxMemoryMib: deps.config.build.maxMemoryMib ?? undefined,
            diskMib: Math.ceil(deps.config.build.diskBytes / 1024 ** 2),
            policy: { mode: 'public', allow: [] },
            claim: {
              token,
              ownerMay: 'run',
              isHidden: true,
              refusal: {
                kind: 'refused',
                code: 'PRECONDITION_FAILED',
                message: `${name} is an image builder that impd made for one build; only remove reaches it`,
              },
            },
            priorityName: builderRequest.imageName,
          }),
        });

        const exec = createGuestExec((request) =>
          deps.imps.openBuilderExec({ id, name, project: null }, request, token),
        );

        await waitForEngine(exec, signal, clock);

        if (deps.testRegistry !== undefined && deps.testRegistry !== null) {
          await writeTestRegistry(exec, deps.testRegistry, signal);
        }

        const readyMs = Math.round(clock.now() - started);

        logger.with({ imp: name }).info('image build: the builder is ready in {readyMs}ms', {
          readyMs,
        });

        return await run(exec, name);
      } finally {
        await removeBuilder(id, name, token);
      }
    },
  };
}

interface BuilderWiring extends Pick<BuildersDeps, 'db'> {
  readonly agent?: Partial<Pick<BuilderImps, 'openBuilderExec'>>;
  readonly reconcilerTimer?: StartTimer;
}

interface BuilderRuntime extends Pick<BuildersDeps, 'testRegistry'> {
  readonly governed: Pick<BuildersDeps, 'imps' | 'creates'>;
  readonly images: Pick<Images, 'resolveImage'> & {
    readonly ensureBuilderImage: BuildersDeps['ensureImage'];
  };
  readonly stopping: AbortSignal;
  readonly openClaims: OpenClaims;
}

export function wireBuilders(
  config: BuildersDeps['config'],
  deps: BuilderWiring,
  runtime: BuilderRuntime,
): BuilderOwner {
  return createBuilders({
    ...runtime,
    config,
    db: deps.db,
    imps: { ...runtime.governed.imps, ...deps.agent },
    creates: runtime.governed.creates,
    ensureImage: runtime.images.ensureBuilderImage,
    ...(deps.reconcilerTimer !== undefined && { startTimer: deps.reconcilerTimer }),
  });
}

const NAME_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

function pickRandomBuilderName(): string {
  const picks = crypto.getRandomValues(new Uint8Array(8));

  return `imp-build-${[...picks].map((pick) => NAME_ALPHABET[pick % NAME_ALPHABET.length]).join('')}`;
}

async function probeStaleClaim(
  db: ImpDatabase,
  id: string,
  token: ClaimToken,
  error: unknown,
): Promise<boolean> {
  if (error instanceof ImpClaimError) {
    return error.code === 'CLAIM_ENDED' || error.code === 'CLAIM_CHANGED';
  }

  if (!isImpdError(error, 'PARKED')) {
    return false;
  }

  const current = await toSettledResult(readImpById(db, id));

  return (
    current.status === 'fulfilled' &&
    checkStoredClaim(current.value?.claim, token, 'remove') !== null
  );
}

const ENGINE_READY_MS = 60_000;
const ENGINE_POLL_MS = 500;

async function waitForEngine(
  exec: GuestExec,
  signal: AbortSignal,
  clock: Pick<Clock, 'now' | 'sleep'>,
): Promise<void> {
  const startedMs = clock.now();
  const deadline = startedMs + ENGINE_READY_MS;

  for (;;) {
    // Just after a boot on a loaded CI host, the agent has sent no exec start inside its limit, so
    // that wait counts as one more poll that missed.
    const info = await exec(['docker', 'info', '--format', '{{.ServerVersion}}'], {
      signal,
      timeoutMs: ENGINE_READY_MS,
    }).catch((error: unknown) => {
      if (!(error instanceof AgentWaitError)) {
        throw error;
      }

      return { exitCode: -1, stdout: '', stderr: error.message };
    });

    if (info.exitCode === 0) {
      return;
    }

    // a poll whose exec start stalls ends past the deadline, so the error names the time it took
    if (clock.now() > deadline) {
      const waitedS = Math.floor((clock.now() - startedMs) / 1000);

      const log = await readEngineLog(exec, signal);

      throw new Error(
        `the builder's engine did not answer in ${String(waitedS)} s: ${info.stderr.trim()}${log}`,
      );
    }

    await clock.sleep(ENGINE_POLL_MS);
  }
}

// imp-agent writes each services.d service's output to /var/log/imp/<service>.log.
const ENGINE_LOG_PATH = '/var/log/imp/docker.log';
const ENGINE_LOG_LINES = 20;

async function readEngineLog(exec: GuestExec, signal: AbortSignal): Promise<string> {
  const tail = await exec(['tail', '-n', String(ENGINE_LOG_LINES), ENGINE_LOG_PATH], {
    signal,
  }).catch((error: unknown) => {
    if (!(error instanceof AgentWaitError)) {
      throw error;
    }

    return null;
  });

  const lines = tail?.stdout.trim() ?? '';

  if (tail?.exitCode !== 0 || lines === '') {
    return '';
  }

  return `\nthe last lines of ${ENGINE_LOG_PATH}:\n${lines}`;
}

// The engine reads certs.d on each pull, so the CA needs no engine restart.
const WRITE_TEST_REGISTRY = [
  'set -e',
  'mkdir -p "/etc/docker/certs.d/$1:$2"',
  'printf "%s" "$3" > "/etc/docker/certs.d/$1:$2/ca.crt"',
  String.raw`printf "%s %s\n" "$4" "$1" >> /etc/hosts`,
].join('\n');

async function writeTestRegistry(
  exec: GuestExec,
  registry: Readonly<BuilderTestRegistry>,
  signal: AbortSignal,
): Promise<void> {
  const ca = await registry.readCA();

  const written = await exec(
    [
      'sh',
      '-c',
      WRITE_TEST_REGISTRY,
      'sh',
      registry.name,
      String(registry.port),
      ca,
      registry.address,
    ],
    { signal },
  );

  if (written.exitCode !== 0) {
    throw new Error(
      `writing the test registry ${registry.name} into the builder: ${written.stderr.trim()}`,
    );
  }
}
