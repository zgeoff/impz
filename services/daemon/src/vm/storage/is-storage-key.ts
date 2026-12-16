// A key is one path segment of letters, digits and hyphens, so no key reaches outside the folder
// that holds the artifacts.
export function isStorageKey(key: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]*$/u.test(key);
}
