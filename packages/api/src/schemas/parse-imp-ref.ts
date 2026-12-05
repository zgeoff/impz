import { NameSchema } from './name-schema';
import { ProjectNameSchema } from './project-name-schema';

export type ImpRef =
  | { readonly kind: 'id'; readonly id: string }
  | { readonly kind: 'name'; readonly project: string | null; readonly name: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

// A name in a project is 3 or more characters with no `--`, so a host label splits one way.
const PROJECT_IMP_NAME = /^(?!.*--).{3,}$/u;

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
    !PROJECT_IMP_NAME.test(name)
  ) {
    return null;
  }

  return { kind: 'name', project, name };
}
