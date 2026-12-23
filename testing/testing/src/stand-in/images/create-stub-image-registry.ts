import { writeFileSync } from 'node:fs';
import { ImageRefSchema } from '@impz/api';
import {
  formatFamiliarRepository,
  parseImageReference,
} from '@impz/daemon/host/imps/docker-contract/parse-image-reference';
import type {
  CommandRunner,
  StreamedRunner,
} from '@impz/daemon/host/platform/process/command-runner';
import type { AgentExecRequest, ExecStream } from '@impz/daemon/host/vm/agent-client/exec-stream';
import { buildStubImageBuilder } from './build-stub-image-builder';
import type { StubBuilderImage } from './build-stub-image-builder';

export interface FetchRunners {
  readonly runCommand: CommandRunner;
  readonly runStreamed: StreamedRunner;
}

export interface StubImageRegistry {
  // says what the registry holds under the reference
  readonly stubImage: (ref: string, image: Readonly<{ digest: string }>) => void;

  // the builder imp's exec, as its Docker answers the commands of an add
  readonly openBuilderExec: (request: AgentExecRequest) => Promise<ExecStream>;

  // the runners, with oci-fetch's reads of the builder image and the format of an image's disk
  // answered in place of the host's
  readonly buildFetchRunners: (runners: Readonly<FetchRunners>) => FetchRunners;
}

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/v;
const BUILDER_DIGEST = `sha256:${new Bun.CryptoHasher('sha256').update('the builder image of a test impd').digest('hex')}`;

// the two zero blocks that end an archive, padded to tar's record size: an empty root filesystem
const EMPTY_TAR_BYTES = 10_240;

// the disk of an image in its stage
const IMAGE_DISK = '/rootfs.ext4';

// The registry behind the builders' stand-in Docker: a pull of a reference that no test stubbed
// fails as Docker's own pull of a missing image does.
export function createStubImageRegistry(): StubImageRegistry {
  const images: Record<string, StubBuilderImage> = {};
  const manifests: Record<string, string> = {};

  const builder = buildStubImageBuilder({
    exported: [new Uint8Array(EMPTY_TAR_BYTES)],

    // unread, because every image the builder holds is in `images`
    repoDigest: '',
    images,
    manifests,
    onPull: (run) => {
      const ref = run.argv.at(-1) ?? '';

      return images[ref] === undefined
        ? {
            code: 1,
            stderr: `Error response from daemon: manifest for ${ref} not found: manifest unknown: manifest unknown\n`,
          }
        : {};
    },
    onBuild: () => ({ code: 1, stderr: 'the test impd builds no image from a Dockerfile\n' }),
  });

  return {
    openBuilderExec: builder.guest.open,
    buildFetchRunners: (runners) => ({
      runCommand: (argv, options) => {
        const [program, verb] = argv;
        const path = argv.at(-1) ?? '';

        if (program === 'oci-fetch' && verb === 'config') {
          return answerCommand(JSON.stringify({ digest: BUILDER_DIGEST, config: {} }));
        }

        // no VM reads the disk, so a few bytes stand in for a filesystem of 4 GiB or more
        if (program === 'truncate' && path.endsWith(IMAGE_DISK)) {
          writeFileSync(path, 'rootfs');

          return answerCommand('');
        }

        return program === 'mkfs.ext4' && path.endsWith(IMAGE_DISK)
          ? answerCommand('')
          : runners.runCommand(argv, options);
      },
      runStreamed: async (argv, onStdout, signal) => {
        if (argv[0] !== 'oci-fetch' || argv[1] !== 'export') {
          return runners.runStreamed(argv, onStdout, signal);
        }

        await onStdout(new Uint8Array(EMPTY_TAR_BYTES));

        return { exitCode: 0, stdout: '', stderr: '' };
      },
    }),
    stubImage: (ref, image) => {
      if (!ImageRefSchema.safeParse(ref).success) {
        throw new Error(`stubImage: ${JSON.stringify(ref)} is no image reference`);
      }

      if (!DIGEST_PATTERN.test(image.digest)) {
        throw new Error(`stubImage: the digest of ${ref} must be sha256: and 64 hex characters`);
      }

      const parsed = parseImageReference(ref);

      // impd pulls a reference with no tag and no digest at `latest`
      const pulled = parsed.tag === null && parsed.digest === null ? `${ref}:latest` : ref;
      const repository = formatFamiliarRepository(parsed);

      images[pulled] = {
        Id: `sha256:${new Bun.CryptoHasher('sha256').update(pulled).digest('hex')}`,
        RepoDigests: [`${repository}@${parsed.digest ?? image.digest}`],
      };

      // a digest in the reference that differs from the image's names an index, and impd takes its
      // digest from the index's manifest for the platform
      if (parsed.digest !== null && parsed.digest !== image.digest) {
        manifests[`${repository}@${parsed.digest}`] = JSON.stringify({
          schemaVersion: 2,
          manifests: [{ digest: image.digest, platform: { os: 'linux', architecture: 'amd64' } }],
        });
      } else {
        // an earlier stub may have made this digest an index
        Reflect.deleteProperty(manifests, `${repository}@${image.digest}`);
      }
    },
  };
}

function answerCommand(stdout: string): ReturnType<CommandRunner> {
  return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
}
