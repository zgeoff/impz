import invariant from 'tiny-invariant';

export function requireRegisteredParts(
  folders: Readonly<Record<string, string>>,
  parts: readonly { readonly name: string }[],
): ReadonlySet<string> {
  const names = new Set<string>();

  for (const part of parts) {
    const name = part.name;

    invariant(!names.has(name), `Duplicate registration: ${name}`);
    invariant(Object.hasOwn(folders, name), `No folder for part: ${name}`);

    names.add(name);
  }

  for (const name of Object.keys(folders)) {
    invariant(names.has(name), `Missing registration: ${name}`);
  }

  return names;
}
