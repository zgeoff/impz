import type * as z from 'zod';

// Lists the location of every object in a schema that keeps a key it doesn't define: a plain
// `z.object` has no catchall, `z.looseObject` has an `unknown` one, and only a `never` catchall,
// from `z.strictObject`, refuses a key.
export function collectLenientObjects(schema: z.ZodType, location = '$'): string[] {
  return walk(schema, location, new Set());
}

// The members of a zod definition that hold another schema, whichever kind of schema it is
interface SchemaDef {
  readonly type: string;
  readonly catchall?: z.ZodType;
  readonly shape?: Readonly<Record<string, z.ZodType>>;
  readonly innerType?: z.ZodType;
  readonly element?: z.ZodType;
  readonly options?: readonly z.ZodType[];
  readonly keyType?: z.ZodType;
  readonly valueType?: z.ZodType;
  readonly left?: z.ZodType;
  readonly right?: z.ZodType;
  readonly items?: readonly z.ZodType[];
  readonly rest?: z.ZodType | null;
  readonly in?: z.ZodType;
  readonly out?: z.ZodType;
  readonly getter?: () => z.ZodType;
}

function walk(schema: z.ZodType, location: string, seen: Set<z.ZodType>): string[] {
  if (seen.has(schema)) {
    return [];
  }

  seen.add(schema);

  const def: SchemaDef = schema.def;
  const own = def.type === 'object' && !isStrict(def) ? [location] : [];

  return [
    ...own,
    ...collectChildren(def, location).flatMap(([child, path]) => walk(child, path, seen)),
  ];
}

function isStrict(def: SchemaDef): boolean {
  return def.catchall?.def.type === 'never';
}

function collectChildren(def: SchemaDef, location: string): [z.ZodType, string][] {
  const candidates: [z.ZodType | null | undefined, string][] = [
    ...Object.entries(def.shape ?? {}).map(([key, child]): [z.ZodType, string] => [
      child,
      `${location}.${key}`,
    ]),
    [def.catchall, `${location}.<catchall>`],
    [def.innerType, location],
    [def.element, `${location}[]`],
    ...(def.options ?? []).map((child, index): [z.ZodType, string] => [
      child,
      `${location}|${index}`,
    ]),
    [def.keyType, `${location}.<key>`],
    [def.valueType, `${location}.<value>`],
    [def.left, `${location}&left`],
    [def.right, `${location}&right`],
    ...(def.items ?? []).map((child, index): [z.ZodType, string] => [
      child,
      `${location}[${index}]`,
    ]),
    [def.rest, `${location}[...]`],
    [def.in, location],
    [def.out, location],
    [def.getter?.(), location],
  ];

  return candidates.filter(
    (entry): entry is [z.ZodType, string] => entry[0] !== null && entry[0] !== undefined,
  );
}
