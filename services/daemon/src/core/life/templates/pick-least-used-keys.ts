export interface UsedTemplate {
  readonly key: string;
  readonly lastUsedMs: number;
}

// the keys that go so that, with the template to keep, at most `max` stay: the least used first
export function pickLeastUsedKeys(
  templates: readonly UsedTemplate[],
  keep: string,
  max: number,
): string[] {
  const others = templates.filter((template) => template.key !== keep);
  const excess = others.length + 1 - max;

  if (excess <= 0) {
    return [];
  }

  return others
    .toSorted((left, right) => left.lastUsedMs - right.lastUsedMs)
    .slice(0, excess)
    .map((template) => template.key);
}
