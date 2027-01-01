import { Visitor, parseSync } from 'oxc-parser';
import invariant from 'tiny-invariant';

const IMPORTS = new Map<string, string>([
  ['../features/commands/create-commands', 'createCommands'],
  ['./create-command-deps', 'createCommandDeps'],
]);

const BINDINGS = new Set(IMPORTS.values());

interface Edit {
  readonly start: number;
  readonly end: number;
}

export function omitCommandsRegistration(source: string, registered: boolean): string {
  const parsed = parseSync('create-guest-parts.ts', source);

  invariant(parsed.errors.length === 0, 'Cannot read the daemon assembly.');

  const edits: Edit[] = [];
  let imports = 0;
  let registrations = 0;

  new Visitor({
    ImportDeclaration(node) {
      const name = IMPORTS.get(node.source.value);

      if (name === undefined) {
        return;
      }

      invariant(node.specifiers.length === 1 && node.specifiers[0]?.local.name === name);
      invariant(source[node.end] === '\n');

      imports += 1;

      edits.push({ start: node.start, end: node.end + 1 });
    },
    ExportNamedDeclaration(node) {
      const declared = node.declaration;

      if (declared?.type === 'TSTypeAliasDeclaration' && declared.id.name === 'CommandDeps') {
        edits.push({ start: node.start, end: node.end });
      }
    },
    CallExpression(node) {
      if (node.callee.type !== 'Identifier' || node.callee.name !== 'createCommands') {
        return;
      }

      const start = source.lastIndexOf('\n', node.start - 1) + 1;

      invariant(
        source.slice(start, node.start).trim() === '' &&
          source.slice(node.end, node.end + 2) === ',\n',
      );

      registrations += 1;

      edits.push({ start, end: node.end + 2 });
    },
  }).visit(parsed.program);

  invariant(registrations === (registered ? 1 : 0), 'Unexpected Commands registrations.');
  invariant(imports === (registered ? IMPORTS.size : 0), 'Unexpected Commands imports.');

  let result = source;

  for (const edit of edits.toSorted((left, right) => right.start - left.start)) {
    result = result.slice(0, edit.start) + result.slice(edit.end);
  }

  new Visitor({
    Identifier(node) {
      invariant(!BINDINGS.has(node.name), `Surviving Commands binding: ${node.name}`);
    },
  }).visit(parseSync('create-guest-parts.ts', result).program);

  return result;
}
