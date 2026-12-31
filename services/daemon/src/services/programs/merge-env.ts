export function mergeEnv(base: readonly string[], over: readonly string[]): string[] {
  const merged = new Map<string, string>();

  for (const entry of [...base, ...over]) {
    merged.set(parseEnvKey(entry), entry);
  }

  return [...merged.values()];
}

export function parseEnvKey(entry: string): string {
  const at = entry.indexOf('=');

  return at === -1 ? entry : entry.slice(0, at);
}
