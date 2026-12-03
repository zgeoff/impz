interface Linked {
  readonly id: string;
  readonly parentId: string | null;
}

// Orders artifacts so each one follows its parent when the parent is in the list.
export function collectParentsFirst<T extends Linked>(items: readonly T[]): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const placed = new Set<string>();

  const ordered: T[] = [];

  const place = (item: T, path: ReadonlySet<string>): void => {
    if (placed.has(item.id) || path.has(item.id)) {
      return;
    }

    const parent = item.parentId === null ? undefined : byId.get(item.parentId);

    if (parent !== undefined) {
      place(parent, new Set([...path, item.id]));
    }

    placed.add(item.id);
    ordered.push(item);
  };

  for (const item of items) {
    place(item, new Set());
  }

  return ordered;
}
