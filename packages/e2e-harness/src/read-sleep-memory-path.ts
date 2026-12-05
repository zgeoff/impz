import { runInContainer } from './instance';

export function pickNewestMemoryPath(listing: string): string {
  const newest = listing.split('\n').find((line) => line !== '');

  if (newest === undefined) {
    throw new Error('no sleep memory file found under /var/lib/imp/artifacts');
  }

  return newest;
}

// A sleep keeps its memory as the `mem` part of a `sleep` artifact in `/var/lib/imp/artifacts`, on
// both storage backends. Call it right after the imp's sleep: the newest `mem` file is that one.
export async function readSleepMemoryPath(): Promise<string> {
  const result = await runInContainer([
    'sh',
    '-c',
    'ls -t /var/lib/imp/artifacts/*/mem 2>/dev/null || true',
  ]);

  return pickNewestMemoryPath(result.stdout);
}
