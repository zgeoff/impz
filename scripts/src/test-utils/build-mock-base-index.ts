interface MockBaseIndexEntry {
  readonly digest: string;
  readonly arch: string;

  // linux when left out
  readonly os?: string;
}

// The JSON of an image index, as `docker buildx imagetools` prints it.
export function buildMockBaseIndex(entries: readonly MockBaseIndexEntry[]): string {
  return JSON.stringify({
    manifests: entries.map((entry) => ({
      digest: entry.digest,
      platform: { os: entry.os ?? 'linux', architecture: entry.arch },
    })),
  });
}
