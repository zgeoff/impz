import invariant from 'tiny-invariant';
import { P, match } from 'ts-pattern';
import type { Definition } from '../write-imp/imp';
import { DefinitionSchema } from './definition-schema';
import { FIELD_RULES } from './field-rules';
import type { CopyPath, Given } from './field-rules';

type Path = 'new' | CopyPath;

type Source = {
  [Route in Path]: { readonly path: Route } & (Route extends 'new'
    ? { readonly from?: never }
    : { readonly from: Definition }) &
    ([Given<Route>] extends [never]
      ? { readonly given?: never }
      : { readonly given: Given<Route> });
}[Path];

export function buildDefinition(source: Source): Definition {
  const entries = Object.entries(FIELD_RULES).map(([name, rules]) => {
    const value = match(rules[source.path])
      .with('ask', () => pickField(source.given, name))
      .with('carry', () => pickField(source.from, name))
      .with({ set: P._ }, (rule) => rule.set)
      .exhaustive();

    return [name, value] as const;
  });

  return DefinitionSchema.parse(Object.fromEntries(entries));
}

function pickField(fields: object | undefined, name: string): unknown {
  invariant(fields !== undefined && Object.hasOwn(fields, name), `Missing imp field: ${name}`);

  return Reflect.get(fields, name);
}
