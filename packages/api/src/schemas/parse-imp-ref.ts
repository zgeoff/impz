import { isProjectImpName } from './is-project-imp-name';
import { NameSchema } from './name-schema';
import { ProjectNameSchema } from './project-name-schema';

export type ImpRef =
  | { readonly kind: 'id'; readonly id: string }
  | { readonly kind: 'name'; readonly project: string | null; readonly name: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function parseImpRef(text: string): ImpRef | null {
  if (UUID.test(text)) {
    return { kind: 'id', id: text };
  }

  const parts = text.split('/');

  if (parts.length === 1) {
    return NameSchema.safeParse(text).success ? { kind: 'name', project: null, name: text } : null;
  }

  const [project, name] = parts;

  if (
    parts.length !== 2 ||
    project === undefined ||
    name === undefined ||
    !ProjectNameSchema.safeParse(project).success ||
    !NameSchema.safeParse(name).success ||
    !isProjectImpName(name)
  ) {
    return null;
  }

  return { kind: 'name', project, name };
}
