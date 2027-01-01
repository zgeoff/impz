import * as z from 'zod';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { formatFamiliarRepository, parseImageReference } from './parse-image-reference';

export const PIN_INSPECT_FORMAT =
  '{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}},"Os":{{json .Os}},"Architecture":{{json .Architecture}},"Config":{{json .Config}}}';

// The docker CLI renders a config with no triggers without the key, and a
// template that names it fails, so impd reads the whole config.
const ConfigSchema = z.object({ OnBuild: z.array(z.unknown()).readonly().nullish() }).nullable();

export const PinInspectSchema = z
  .object({
    Id: z.string(),
    RepoDigests: z.array(z.string()).readonly().nullable(),
    Os: z.string(),
    Architecture: z.string(),
    Config: ConfigSchema,
  })
  .transform((inspect) => ({
    Id: inspect.Id,
    RepoDigests: inspect.RepoDigests,
    Os: inspect.Os,
    Architecture: inspect.Architecture,
    OnBuild: inspect.Config?.OnBuild ?? null,
  }));

export type PinInspect = z.output<typeof PinInspectSchema>;

// The architecture names containerd's platforms.Normalize maps.
const ARCHITECTURES = new Map([
  ['x86_64', 'amd64'],
  ['x86-64', 'amd64'],
  ['aarch64', 'arm64'],
  ['i386', '386'],
  ['i686', '386'],
]);

export function formatPlatform(os: string, architecture: string): string {
  const arch = architecture.toLowerCase();

  return `${os.toLowerCase()}/${ARCHITECTURES.get(arch) ?? arch}`;
}

export function normalizePlatform(os: string, architecture: string): string {
  const platform = formatPlatform(os, architecture);

  // 32-bit arm needs a platform variant that the engine's version output lacks.
  if (!/^linux\/[a-z0-9]+$/v.test(platform) || platform === 'linux/arm') {
    throw new Error(
      `impd builds images on linux hosts other than 32-bit arm, not ${os}/${architecture.toLowerCase()}`,
    );
  }

  return platform;
}

export function checkImagePlatform(
  subject: string,
  inspect: Readonly<PinInspect>,
  platform: string,
): Refused | null {
  const imagePlatform = formatPlatform(inspect.Os, inspect.Architecture);

  return imagePlatform === platform
    ? null
    : buildRefused(
        'BAD_REQUEST',
        `${subject} is for ${imagePlatform}, and the builder builds for ${platform}`,
      );
}

export function pickRepoDigest(ref: string, repoDigests: readonly string[]): string | null {
  const parsed = parseImageReference(ref);
  const repository = formatFamiliarRepository(parsed);

  if (parsed.digest !== null) {
    return `${repository}@${parsed.digest}`;
  }

  const own = repoDigests.find((entry) => entry.split('@')[0] === repository);

  return own ?? repoDigests[0] ?? null;
}
