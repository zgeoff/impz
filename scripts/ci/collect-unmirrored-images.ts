const prefix = 'ghcr.io/zgeoff/impz-mirror/';
const digestSuffix = /@sha256:[0-9a-f]{64}$/u;

export interface MirroredImageFile {
  readonly path: string;
  readonly text: string;
}

// The image references in these files that the mirror does not hold, or that no digest pins, as
// `path: reference`. A Dockerfile's FROM lines and syntax line are read, and in any other file each
// quoted reference that names a digest.
export function collectUnmirroredImages(files: readonly MirroredImageFile[]): string[] {
  return files.flatMap((file) =>
    collectReferences(file)
      .filter((ref) => !ref.startsWith(prefix) || !digestSuffix.test(ref))
      .map((ref) => `${file.path}: ${ref}`),
  );
}

const digestLiteralPattern = /'(?<ref>[^'\s]*@sha256:[0-9a-f]{64})'/gu;
const fromPattern = /^FROM\s+(?:--\S+\s+)*(?<ref>\S+)(?:\s+AS\s+(?<stage>\S+))?/iu;
const syntaxPattern = /^#\s*syntax=(?<ref>\S+)/u;

function collectReferences(file: MirroredImageFile): string[] {
  if (!/(?:^|\/)Dockerfile[^/]*$/u.test(file.path)) {
    return [...file.text.matchAll(digestLiteralPattern)].flatMap(
      (found) => found.groups?.['ref'] ?? [],
    );
  }

  const stages = new Set<string>(['scratch']);

  const references: string[] = [];

  for (const line of file.text.split('\n')) {
    const syntax = syntaxPattern.exec(line)?.groups?.['ref'];
    const from = fromPattern.exec(line)?.groups;
    const ref = from?.['ref'];

    if (syntax !== undefined) {
      references.push(syntax);
    }

    if (ref !== undefined && !stages.has(ref)) {
      references.push(ref);
    }

    if (from?.['stage'] !== undefined) {
      stages.add(from['stage']);
    }
  }

  return references;
}
