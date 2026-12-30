import { runDocker } from './run-docker';

export interface PullOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (durationMs: number) => Promise<void>;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export async function pullDockerImage(image: string, options: PullOptions = {}): Promise<void> {
  const attempts = options.attempts ?? 4;
  const sleep = options.sleep ?? Bun.sleep;
  let delayMs = options.delayMs ?? 5000;

  for (let attempt = 1; ; attempt++) {
    try {
      await runDocker(['pull', '--quiet', image], options.environment);

      return;
    } catch (error) {
      if (!(error instanceof Error) || !isTransientRegistryFailure(error.message)) {
        throw error;
      }

      if (attempt >= attempts) {
        throw new Error(`docker pull ${image} still failed after ${String(attempts)} attempts`, {
          cause: error,
        });
      }

      console.error(
        `docker pull ${image}: the registry failed for now, pulling again in ${String(delayMs)} ms (attempt ${String(attempt + 1)} of ${String(attempts)})`,
      );

      await sleep(delayMs);

      delayMs *= 2;
    }
  }
}

// ghcr.io has answered a pull of a pinned digest it holds with "manifest unknown", and the same
// pull passed seconds later; registries also answer a burst with a 429 or a 5xx.
const TRANSIENT_REGISTRY_FAILURE =
  /manifest unknown|toomanyrequests|too many requests|\b(?:429|500|502|503|504)\b|i\/o timeout|TLS handshake timeout|connection reset by peer|unexpected EOF/iu;

function isTransientRegistryFailure(output: string): boolean {
  return TRANSIENT_REGISTRY_FAILURE.test(output);
}
