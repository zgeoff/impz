// An ID source for a test: each ID is a UUIDv7 that sorts by the time it was given, as the daemon's
// IDs do.
export function buildTimeSortedIds(): { readonly next: (nowMs: number) => string } {
  return { next: (nowMs) => Bun.randomUUIDv7('hex', nowMs) };
}
