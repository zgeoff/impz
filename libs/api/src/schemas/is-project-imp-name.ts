// A name in a project is 3 or more characters with no `--`, so a host label splits one way.
const PROJECT_IMP_NAME = /^(?!.*--).{3,}$/u;

export function isProjectImpName(name: string): boolean {
  return PROJECT_IMP_NAME.test(name);
}
