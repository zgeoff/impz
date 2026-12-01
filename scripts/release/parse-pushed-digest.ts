const pushedPattern = /\bdigest: (?<digest>sha256:[0-9a-f]{64}) size: \d+/u;

// `docker push` ends with the digest of the manifest it uploaded, so the digest names what this
// runner pushed, whatever the tag points at a moment later.
export function parsePushedDigest(output: string): string | null {
  return pushedPattern.exec(output)?.groups?.['digest'] ?? null;
}
