import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import type { SpawnProcess } from '../../platform/process/types';
import { ArtifactSetError } from './artifact-set-error';
import { buildIndexText } from './build-index-text';
import type { ArtifactRepository, BlobDescriptor } from './types';

// the exit code of oci-fetch for a blob or an index that the registry lacks
const EXIT_MISSING = 3;

// what the repository needs of oci-fetch: its output, its exit, and a way to stop it
interface RegistryChild {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly kill: () => void;
}

interface RegistrySpawnOptions {
  readonly stdin: ReadableStream<Uint8Array> | 'ignore';
  readonly stdout: 'pipe';
  readonly stderr: 'pipe';
  readonly env: Record<string, string | undefined>;
  readonly signal: AbortSignal;
}

// Bun's spawn, or a stand-in that returns only what the repository needs
/* @internal */
export type SpawnRegistryStandIn = (argv: string[], options: RegistrySpawnOptions) => RegistryChild;

type SpawnRegistry = SpawnProcess | SpawnRegistryStandIn;

interface RegistryRepositoryDeps {
  readonly spawn: SpawnRegistry;

  // the repository from impd's `IMP_ARTIFACT_REGISTRY` setting, and nothing a caller names
  readonly repository: string;

  // `oci-fetch` by default
  readonly bin?: string;

  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface Finished {
  readonly exitCode: number;
  readonly stderr: string;
}

// A registry as an OCI repository, through the commands of oci-fetch. Credentials come from the
// Docker config file that oci-fetch reads, which `DOCKER_CONFIG` names.
export function createRegistryRepository(
  deps: Readonly<RegistryRepositoryDeps>,
): ArtifactRepository {
  const bin = deps.bin ?? 'oci-fetch';

  const spawn = (
    command: string,
    args: readonly string[],
    stdin: ReadableStream<Uint8Array> | 'ignore',
    signal: AbortSignal,
  ) =>
    deps.spawn([bin, command, deps.repository, ...args], {
      stdin,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...deps.env },
      signal,
    });

  // the commands that print nothing to stdout, so a pipe that nobody reads cannot fill
  const runQuiet = async (
    command: string,
    args: readonly string[],
    stdin: ReadableStream<Uint8Array> | 'ignore',
    signal: AbortSignal,
  ): Promise<Finished> => {
    const child = spawn(command, args, stdin, signal);

    const stdout = new Response(child.stdout).text();

    const finished = await finish(child);

    await stdout;

    return finished;
  };

  const openBlob = (
    blob: Readonly<BlobDescriptor>,
    signal: AbortSignal,
  ): ReadableStream<Uint8Array> => {
    const child = spawn('blob-get', toBlobArgs(blob), 'ignore', signal);

    const stderr = new Response(child.stderr).text();

    const reader = child.stdout.getReader();

    // The exit code arrives after the last byte, so a failure ends the stream with an error.
    const checkExit = async (): Promise<void> => {
      const exitCode = await child.exited;

      if (exitCode === EXIT_MISSING) {
        throw new ArtifactSetError('BLOB_MISSING', `the registry has no blob ${blob.digest}`);
      }

      if (exitCode !== 0) {
        const message = await stderr;

        throw new Error(`oci-fetch blob-get exited ${String(exitCode)}: ${message.trim()}`);
      }
    };

    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const next = await reader.read();

        if (next.done) {
          await checkExit();

          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      },
      cancel: async () => {
        child.kill();

        await reader.cancel();
      },
    });
  };

  return {
    kind: 'registry',

    hasBlob: async (blob, signal) => {
      const finished = await runQuiet('blob-has', toBlobArgs(blob), 'ignore', signal);

      if (finished.exitCode === EXIT_MISSING) {
        return false;
      }

      requireOk('blob-has', finished);

      return true;
    },

    putBlob: async (blob, body, signal) => {
      const args = [blob.digest, String(blob.sizeBytes), blob.mediaType];

      const finished = await runQuiet('blob-put', args, body, signal);

      requireOk('blob-put', finished);
    },

    openBlob: (blob, signal) => Promise.resolve(openBlob(blob, signal)),

    putIndex: async (name, index, signal) => {
      const body = new Response(buildIndexText(index)).body ?? 'ignore';

      const finished = await runQuiet('index-put', [toRegistryTag(name)], body, signal);

      requireOk('index-put', finished);
    },

    readIndex: async (name, signal) => {
      const child = spawn('index-get', [toRegistryTag(name)], 'ignore', signal);

      const stdout = new Response(child.stdout).text();

      const finished = await finish(child);
      const text = await stdout;

      const isMissing = finished.exitCode === EXIT_MISSING;

      if (!isMissing) {
        requireOk('index-get', finished);
      }

      return isMissing ? undefined : OciIndexSchema.parse(JSON.parse(text));
    },
  };
}

async function finish(child: RegistryChild): Promise<Finished> {
  const stderr = new Response(child.stderr).text();

  const exitCode = await child.exited;
  const message = await stderr;

  return { exitCode, stderr: message };
}

function toBlobArgs(blob: Readonly<BlobDescriptor>): string[] {
  return [blob.digest, blob.mediaType];
}

function requireOk(command: string, finished: Readonly<Finished>): void {
  if (finished.exitCode !== 0) {
    const message = finished.stderr.trim();

    throw new Error(`oci-fetch ${command} exited ${String(finished.exitCode)}: ${message}`);
  }
}

// An OCI tag takes letters, digits, `.`, `-` and `_`, up to 128 characters. Any other character,
// and `_`, becomes `_` and the hex of its UTF-8 bytes, so two names never share a tag.
function toRegistryTag(name: string): string {
  const tag = name.replaceAll(/[^A-Za-z0-9.-]/gu, (char) =>
    [...Buffer.from(char)].map((byte) => `_${byte.toString(16).padStart(2, '0')}`).join(''),
  );

  if (tag === '' || tag.length > 128 || tag.startsWith('.') || tag.startsWith('-')) {
    throw new ArtifactSetError('SET_INVALID', `${JSON.stringify(name)} cannot name a registry tag`);
  }

  return tag;
}
