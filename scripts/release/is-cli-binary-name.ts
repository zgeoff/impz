const cliPattern = /^impz?-(?:linux|darwin)-/u;

// Whether a release asset is a CLI binary that a build attaches, such as impz-linux-x64.
export function isCLIBinaryName(name: string): boolean {
  return cliPattern.test(name);
}
