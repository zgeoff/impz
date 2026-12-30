import { Visitor, parseSync } from 'oxc-parser';
import type { Expression } from 'oxc-parser';
import { hasSQLImpUpdate } from './has-imp-disk-update';

const PORT_FIELD = /^(?:servicePorts|service_ports)$/u;
const PORT_COLUMN = /^service_ports$/u;

export function hasServicePortUpdate(file: string, source: string): boolean {
  if (!/\b(?:servicePorts|service_ports|writeServicePorts)\b/u.test(source)) {
    return false;
  }

  let found = false;

  const aliases = new Set<string>();

  const hasPorts = (
    value: Expression | { readonly type: 'SpreadElement' } | null | undefined,
  ): boolean => {
    if (value?.type === 'Identifier') {
      return aliases.has(value.name);
    }

    return (
      value?.type === 'ObjectExpression' &&
      value.properties.some((property) => {
        if (property.type === 'SpreadElement') {
          return hasPorts(property.argument);
        }

        const key = property.key;

        return (
          (key.type === 'Identifier' && !property.computed && PORT_FIELD.test(key.name)) ||
          (key.type === 'Literal' && typeof key.value === 'string' && PORT_FIELD.test(key.value))
        );
      })
    );
  };

  const visitor = new Visitor({
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier' && hasPorts(node.init)) {
        aliases.add(node.id.name);
      }
    },
    CallExpression(node) {
      const callee = node.callee;
      const name = callee.type === 'MemberExpression' ? callee.property : callee;

      found ||= name.type === 'Identifier' && name.name === 'writeServicePorts';

      if (name.type === 'Identifier' && name.name === 'writeImp') {
        found ||= hasPorts(node.arguments[2]);
      }

      if (name.type === 'Identifier' && name.name === 'set' && callee.type === 'MemberExpression') {
        const updated = callee.object;

        if (
          updated.type === 'CallExpression' &&
          updated.callee.type === 'MemberExpression' &&
          updated.callee.property.type === 'Identifier' &&
          updated.callee.property.name === 'updateTable' &&
          updated.arguments[0]?.type === 'Literal' &&
          updated.arguments[0].value === 'imps'
        ) {
          found ||= hasPorts(node.arguments[0]);
        }
      }
    },
    TemplateLiteral(node) {
      found ||= hasSQLImpUpdate(node.quasis.map((part) => part.value.raw).join('?'), PORT_COLUMN);
    },
    Literal(node) {
      found ||= typeof node.value === 'string' && hasSQLImpUpdate(node.value, PORT_COLUMN);
    },
  });

  visitor.visit(parseSync(file, source, { preserveParens: false }).program);

  return found;
}
