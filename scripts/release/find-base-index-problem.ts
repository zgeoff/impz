import type { GuestArch } from './types.ts';

const PLATFORMS = [
  { arch: 'x86_64', platform: 'linux/amd64' },
  { arch: 'arm64', platform: 'linux/arm64' },
] as const satisfies readonly { readonly arch: GuestArch; readonly platform: string }[];

// The index must hold the image that each architecture's runner checked, by digest and for its
// linux platform, and nothing else, so no image reaches the tag that no check saw. A tree from
// before the arm64 guest has no arm64 digest, and its index holds the x86_64 image alone.
export function findBaseIndexProblem(
  rawIndex: string,
  checked: Readonly<Partial<Record<GuestArch, string>>>,
): string | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawIndex);
  } catch {
    return 'the index is not JSON';
  }

  const manifests =
    typeof parsed === 'object' && parsed !== null && 'manifests' in parsed
      ? parsed.manifests
      : null;

  if (!Array.isArray(manifests)) {
    return 'the index has no manifests';
  }

  const found = manifests.map((manifest: unknown) => parseManifestFacts(manifest));

  const wanted = PLATFORMS.flatMap((entry) => {
    const digest = checked[entry.arch];

    return digest === undefined ? [] : [{ platform: entry.platform, digest }];
  });

  const isExact =
    found.length === wanted.length &&
    wanted.every((want) =>
      found.some((entry) => entry.digest === want.digest && entry.platform === want.platform),
    );

  if (isExact) {
    return null;
  }

  return `the index holds [${formatManifests(found)}], want [${formatManifests(wanted)}]`;
}

interface ManifestFacts {
  readonly digest: string | null;
  readonly platform: string | null;
}

function parseManifestFacts(manifest: unknown): ManifestFacts {
  if (typeof manifest !== 'object' || manifest === null) {
    return { digest: null, platform: null };
  }

  const digest =
    'digest' in manifest && typeof manifest.digest === 'string' ? manifest.digest : null;

  const platform = 'platform' in manifest ? manifest.platform : null;

  if (
    typeof platform !== 'object' ||
    platform === null ||
    !('os' in platform) ||
    typeof platform.os !== 'string' ||
    !('architecture' in platform) ||
    typeof platform.architecture !== 'string'
  ) {
    return { digest, platform: null };
  }

  return { digest, platform: `${platform.os}/${platform.architecture}` };
}

function formatManifests(entries: readonly ManifestFacts[]): string {
  return entries.map((entry) => `${String(entry.platform)} ${String(entry.digest)}`).join(', ');
}
