export function findField(input: unknown, field: string): string | null {
  if (typeof input !== 'object' || input === null) {
    return null;
  }

  const value: unknown = Reflect.get(input, field);

  return typeof value === 'string' ? value : null;
}
