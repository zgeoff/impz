import type { GuestArch } from './types.ts';

const PLATFORMS = [
  { arch: 'x86_64', architecture: 'amd64' },
  { arch: 'arm64', architecture: 'arm64' },
] as const satisfies readonly { readonly arch: GuestArch; readonly architecture: string }[];

// The index must hold the image that each architecture's runner checked, by digest, and nothing
// else, so no image reaches the tag that no check saw.
export function findBaseIndexProblem(
  rawIndex: string,
  checked: Readonly<Record<GuestArch, string>>,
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

  const wanted = PLATFORMS.map((platform) => ({
    architecture: platform.architecture,
    digest: checked[platform.arch],
  }));

  const isExact =
    found.length === wanted.length &&
    wanted.every((want) =>
      found.some(
        (entry) => entry.digest === want.digest && entry.architecture === want.architecture,
      ),
    );

  if (isExact) {
    return null;
  }

  return `the index holds [${formatManifests(found)}], want [${formatManifests(wanted)}]`;
}

interface ManifestFacts {
  readonly digest: string | null;
  readonly architecture: string | null;
}

function parseManifestFacts(manifest: unknown): ManifestFacts {
  if (typeof manifest !== 'object' || manifest === null) {
    return { digest: null, architecture: null };
  }

  const digest =
    'digest' in manifest && typeof manifest.digest === 'string' ? manifest.digest : null;

  const platform = 'platform' in manifest ? manifest.platform : null;

  const architecture =
    typeof platform === 'object' &&
    platform !== null &&
    'architecture' in platform &&
    typeof platform.architecture === 'string'
      ? platform.architecture
      : null;

  return { digest, architecture };
}

function formatManifests(entries: readonly ManifestFacts[]): string {
  return entries.map((entry) => `${String(entry.architecture)} ${String(entry.digest)}`).join(', ');
}
