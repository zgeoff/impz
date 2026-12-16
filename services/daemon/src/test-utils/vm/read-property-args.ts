// the `-o key=value` arguments of a create or a clone
export function readPropertyArgs(args: readonly string[]): Record<string, string> {
  const properties: Record<string, string> = {};

  for (const [index, arg] of args.entries()) {
    const [key = '', value = ''] = arg.split('=');

    if (args[index - 1] === '-o') {
      properties[key] = value;
    }
  }

  return properties;
}
