// A version older than the one npm's `latest` names goes out under `previous`, so a rerun of an
// older release never moves `latest` backwards. With no `latest` yet, the version takes it.
export function pickClientDistTag(version: string, latest: string): 'latest' | 'previous' {
  if (latest === '') {
    return 'latest';
  }

  return Bun.semver.order(version, latest) < 0 ? 'previous' : 'latest';
}
