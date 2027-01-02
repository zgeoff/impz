import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Log } from '../../../core/tables/types';
import type { ClaimToken, OpenClaims } from '../../../core/write-imp/claim';
import { BUILDER_IMAGE } from '../constants';
import type {
  BuilderExecBackend,
  BuilderTestRegistry,
  Builders,
  GuestExec,
  Images,
  NewBuilder,
  StartTimer,
} from '../types';
import { createGuestExec } from './create-guest-exec';

const REMOVE_RETRY_MS = 30_000;

interface BuilderImps extends BuilderExecBackend {
  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<Refused | null>;
}

export interface BuildersDeps {
  readonly config: {
    readonly build: {
      readonly memoryMib: number;
      readonly maxMemoryMib: number | null;
      readonly diskBytes: number;
    };
  };
  readonly log: Log;
  readonly imps: BuilderImps;

  readonly createImp: (builder: NewBuilder) => Promise<Refused | null>;

  // whether a removal was refused, or failed, because the builder's claim ended or changed
  readonly probeStaleClaim: (id: string, token: ClaimToken, failure: unknown) => Promise<boolean>;

  // whether the guest's agent sent no exec start inside its limit
  readonly isExecWaitError: (error: unknown) => error is Error;
  readonly images: Pick<Images, 'resolveImage'>;

  readonly ensureImage: (signal: AbortSignal) => Promise<Refused | null>;

  readonly testRegistry?: BuilderTestRegistry | null;

  readonly startTimer: StartTimer;
  readonly stopping: AbortSignal;
  readonly openClaims: OpenClaims;

  readonly clock: Pick<Clock, 'now' | 'sleep'>;

  readonly pickBuilderName?: () => string;
}

type RemovalOutcome = 'removed' | 'stale' | 'retry';

export function createBuilders(deps: BuildersDeps): Builders {
  const pickBuilderName = deps.pickBuilderName ?? pickRandomBuilderName;

  const retrying = new Set<string>();

  const removeOnce = async (
    id: string,
    name: string,
    token: ClaimToken,
  ): Promise<RemovalOutcome> => {
    const removal = await toSettledResult(deps.imps.destroyImpId(id, token));

    const failure: unknown = removal.status === 'rejected' ? removal.reason : removal.value;

    if (failure === null) {
      return 'removed';
    }

    const isStale = await deps.probeStaleClaim(id, token, failure);

    if (isStale) {
      return 'stale';
    }

    if (!deps.stopping.aborted) {
      deps.log.error(
        'image build: the builder survives its removal, tried again every {retryS} s: {error}',
        {
          imp: name,
          retryS: REMOVE_RETRY_MS / 1000,
          error: isRefused(failure) ? failure.message : getErrorMessage(failure),
        },
      );
    }

    return 'retry';
  };

  const removeLater = (id: string, name: string, token: ClaimToken): void => {
    const key = JSON.stringify([id, token]);

    if (retrying.has(key)) {
      return;
    }

    retrying.add(key);

    const tryAgain = async () => {
      if (deps.stopping.aborted) {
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

      deps.log.info(message, { imp: name });
    };

    const scheduleRetry = () => {
      if (deps.stopping.aborted) {
        retrying.delete(key);

        return;
      }

      deps.startTimer(() => {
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
      deps.log.info('removing a builder that a stopped impd left', { imp: imp.name });

      return removeBuilder(imp.id, imp.name, claims.buildToken(key));
    },
  });

  return {
    withBuilder: async (builderRequest, run) => {
      const signal = builderRequest.signal;

      const missing = await deps.ensureImage(signal);

      if (missing !== null) {
        return missing;
      }

      signal.throwIfAborted();

      const id = Bun.randomUUIDv7();
      const name = pickBuilderName();
      const started = deps.clock.now();
      const key = `builder/${id}`;
      const token = claims.buildToken(key);

      try {
        const refused = await deps.createImp({
          name,
          image: BUILDER_IMAGE,
          signal,
          readInput: async () => {
            const image = await deps.images.resolveImage(BUILDER_IMAGE);

            if (isRefused(image)) {
              return image;
            }

            return {
              id,
              name,
              image,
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
                  message: `${name} is an image builder that impd made for one build; impd removes it when the build ends`,
                },
              },
              priorityName: builderRequest.imageName,
            };
          },
        });

        if (refused !== null) {
          return refused;
        }

        const exec = createGuestExec(
          (request) => deps.imps.openBuilderExec({ id, name, project: null }, request, token),
          deps.startTimer,
        );

        await waitForEngine(deps, exec, signal);

        if (deps.testRegistry !== undefined && deps.testRegistry !== null) {
          await writeTestRegistry(exec, deps.testRegistry, signal);
        }

        const readyMs = Math.round(deps.clock.now() - started);

        deps.log.info('image build: the builder is ready in {readyMs}ms', { imp: name, readyMs });

        return await run(exec, name);
      } finally {
        await removeBuilder(id, name, token);
      }
    },
  };
}

const NAME_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

function pickRandomBuilderName(): string {
  const picks = crypto.getRandomValues(new Uint8Array(8));

  return `imp-build-${[...picks].map((pick) => NAME_ALPHABET[pick % NAME_ALPHABET.length]).join('')}`;
}

const ENGINE_READY_MS = 60_000;
const ENGINE_POLL_MS = 500;

type EngineWaitDeps = Pick<BuildersDeps, 'clock' | 'isExecWaitError'>;

async function waitForEngine(
  deps: EngineWaitDeps,
  exec: GuestExec,
  signal: AbortSignal,
): Promise<void> {
  const clock = deps.clock;
  const startedMs = clock.now();
  const deadline = startedMs + ENGINE_READY_MS;

  for (;;) {
    // Just after a boot on a loaded CI host, the agent has sent no exec start inside its limit, so
    // that wait counts as one more poll that missed.
    const info = await exec(['docker', 'info', '--format', '{{.ServerVersion}}'], {
      signal,
      timeoutMs: ENGINE_READY_MS,
    }).catch((error: unknown) => {
      if (!deps.isExecWaitError(error)) {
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

      const log = await readEngineLog(deps, exec, signal);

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

async function readEngineLog(
  deps: EngineWaitDeps,
  exec: GuestExec,
  signal: AbortSignal,
): Promise<string> {
  const tail = await exec(['tail', '-n', String(ENGINE_LOG_LINES), ENGINE_LOG_PATH], {
    signal,
  }).catch((error: unknown) => {
    if (!deps.isExecWaitError(error)) {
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
