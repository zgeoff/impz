export interface MirrorCopy {
  // the image on Docker Hub, by digest
  readonly source: string;

  // the mirror's copy, with the tag and the same digest
  readonly destination: string;
}

const mirrorPattern =
  /ghcr\.io\/zgeoff\/impz-mirror\/(?<path>[a-z0-9._/-]+):(?<tag>[A-Za-z0-9._-]+)@(?<digest>sha256:[0-9a-f]{64})/gu;

// Each image of the mirror that the texts name, as a copy from Docker Hub that keeps the digest.
// Every path under impz-mirror/ is a Docker Hub repository, such as library/busybox.
export function collectMirrorCopies(texts: readonly string[]): MirrorCopy[] {
  const copies = new Map<string, MirrorCopy>();

  for (const text of texts) {
    for (const found of text.matchAll(mirrorPattern)) {
      const path = found.groups?.['path'];
      const tag = found.groups?.['tag'];
      const digest = found.groups?.['digest'];

      if (path !== undefined && tag !== undefined && digest !== undefined) {
        copies.set(`${path}:${tag}@${digest}`, {
          source: `docker.io/${path}@${digest}`,
          destination: `ghcr.io/zgeoff/impz-mirror/${path}:${tag}@${digest}`,
        });
      }
    }
  }

  return [...copies.values()].toSorted((first, second) =>
    first.destination.localeCompare(second.destination),
  );
}
