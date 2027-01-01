import type { PublicProcedure } from '@impz/api/public';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { TargetSchemas } from './types';

interface Shape {
  readonly type: string;
  readonly catchall?: z.ZodType;
  readonly shape?: Readonly<Record<string, z.ZodType>>;
  readonly innerType?: z.ZodType;
  readonly element?: z.ZodType;
  readonly keyType?: z.ZodType;
  readonly valueType?: z.ZodType;
  readonly options?: readonly z.ZodType[];
  readonly items?: readonly z.ZodType[];
  readonly rest?: z.ZodType | null;
  readonly left?: z.ZodType;
  readonly right?: z.ZodType;
  readonly in?: z.ZodType;
  readonly out?: z.ZodType;
  readonly getter?: () => z.ZodType;
}

const TEMPLATE_CALLS = new Set(['images.add', 'images.addStream']);

export function checkProcedureTargets(
  path: string,
  procedure: PublicProcedure,
  schemas: TargetSchemas,
): void {
  const access = procedure.rules.access;
  const named = access.on === 'imp' || access.on === 'grant' ? access.fields : [];
  const targets = access.on === 'create' ? ['name'] : named;
  const filter = access.on === 'any' ? access.filter : undefined;

  const declared = new Set([...targets, ...(filter === undefined ? [] : [filter])]);
  const found = new Set<string>();
  const active = new Set<z.ZodType>();

  const inspect = (schema: z.ZodType, field: string, optional: boolean, canRead: boolean): void => {
    invariant(!active.has(schema), `Recursive input in ${path}`);

    const def: Shape = schema.def;

    invariant(
      field !== '' || declared.size === 0 || def.type !== 'transform',
      `Opaque target transform in ${path}`,
    );

    // A refinement can require the filter. If another field is required, we cannot prove omission
    // without guessing which values the refinement accepts.
    if (field === '' && filter !== undefined && (schema.def.checks?.length ?? 0) > 0) {
      invariant(schema.safeParse({}).success, `Invalid list filter on ${path}`);
    }

    const placement =
      (access.on === 'create' || path === 'imps.fork') &&
      field === 'name' &&
      schema === schemas.NameSchema;

    // Access finds the imp that a template is made from by this field, as the rules of an image can't
    // name an imp.
    if (TEMPLATE_CALLS.has(path) && field === 'imp' && schema === schemas.ImpRefSchema) {
      return;
    }

    if (schema === schemas.ImpRefSchema || placement) {
      // a call that makes an imp names a new one, so no field of it may refer to an imp
      const mayName = access.on !== 'create' || placement;

      invariant(declared.has(field) && mayName, `Hidden imp in ${path}: ${field}`);
      invariant(canRead, `Unreadable imp field ${field} in ${path}`);

      if (field === filter) {
        invariant(
          optional && procedure.rules.refusals.includes('NOT_FOUND'),
          `Invalid list filter on ${path}`,
        );
      }

      found.add(field);

      return;
    }

    active.add(schema);

    if (def.type === 'object') {
      invariant(def.catchall?.def.type === 'never', `Lenient input in ${path}`);

      for (const [key, child] of Object.entries(def.shape ?? {})) {
        const top = field === '';
        const childName = top ? key : `${field}.${key}`;

        if (top && declared.has(key)) {
          invariant(isStringField(child), `Unreadable imp field ${key} in ${path}`);
        }

        if (top && key === filter) {
          const omitted = z.strictObject({ [key]: child }).safeParse({});

          invariant(omitted.success, `Invalid list filter on ${path}`);
        }

        inspect(child, childName, false, canRead && top);
      }
    }

    for (const child of [
      def.innerType,
      def.left,
      def.right,
      def.in,
      def.out,
      def.getter?.(),
      ...(def.options ?? []),
    ]) {
      if (child !== undefined) {
        inspect(child, field, optional || def.type === 'optional', canRead);
      }
    }

    for (const child of [def.element, def.keyType, def.valueType, def.rest, ...(def.items ?? [])]) {
      if (child !== undefined && child !== null) {
        inspect(child, field, false, false);
      }
    }

    active.delete(schema);
  };

  inspect(procedure.input, '', false, true);

  for (const field of declared) {
    invariant(found.has(field), `Missing imp field ${field} in ${path}`);
  }
}

function isStringField(schema: z.ZodType, ancestors: ReadonlySet<z.ZodType> = new Set()): boolean {
  if (ancestors.has(schema)) {
    return false;
  }

  const def: Shape = schema.def;

  if (def.type === 'string') {
    return true;
  }

  const visited = new Set(ancestors).add(schema);

  const output = def.out ?? def.innerType ?? def.getter?.();

  if (output !== undefined) {
    return isStringField(output, visited);
  }

  return def.options?.every((option) => isStringField(option, visited)) === true;
}
