const tarballPattern = /^impz-client-(?<version>\S+)\.tgz$/u;

export function readClientVersion(name: string): string {
  const version = tarballPattern.exec(name)?.groups?.['version'];

  if (version === undefined) {
    throw new Error(`${name} is not a packed @impz/client tarball`);
  }

  return version;
}
