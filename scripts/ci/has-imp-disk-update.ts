import { Visitor, parseSync } from 'oxc-parser';
import type { Directive, Expression, Statement } from 'oxc-parser';

const DISK_COLUMN = /\b(?:disk_bytes|disk_grow_pending|disk_changed_at_ms)\b/iu;

// The schema types cover typed Kysely updates. Also check literal SQL and direct const aliases.
export function hasImpDiskUpdate(file: string, source: string): boolean {
  if (!DISK_COLUMN.test(source)) {
    return false;
  }

  let found = false;

  const visitor = new Visitor({
    Program(node) {
      found ||= hasConstDiskUpdate(node.body);
    },
    BlockStatement(node) {
      found ||= hasConstDiskUpdate(node.body);
    },
    TemplateLiteral(node) {
      found ||= hasSQLDiskUpdate(node.quasis.map((part) => part.value.raw).join('?'));
    },
    Literal(node) {
      found ||= typeof node.value === 'string' && hasSQLDiskUpdate(node.value);
    },
  });

  visitor.visit(parseSync(file, source, { preserveParens: false }).program);

  return found;
}

// Follow literal objects and const aliases in this statement list using their initial keys.
function hasConstDiskUpdate(statements: readonly (Statement | Directive)[]): boolean {
  const diskValues = new Set<string>();

  return statements.some((entry) => {
    const statement = entry.type === 'ExportNamedDeclaration' ? entry.declaration : entry;

    if (statement?.type === 'VariableDeclaration') {
      return statement.declarations.some((declaration) => {
        const value = declaration.init;

        if (
          statement.kind === 'const' &&
          declaration.id.type === 'Identifier' &&
          value !== null &&
          isDiskValue(value, diskValues)
        ) {
          diskValues.add(declaration.id.name);
        }

        return value !== null && isConstDiskUpdate(value, diskValues);
      });
    }

    if (statement?.type === 'ExpressionStatement') {
      return isConstDiskUpdate(statement.expression, diskValues);
    }

    return (
      statement?.type === 'ReturnStatement' &&
      statement.argument !== null &&
      isConstDiskUpdate(statement.argument, diskValues)
    );
  });
}

const DISK_IDENTIFIER = /^(?:disk_bytes|disk_grow_pending|disk_changed_at_ms)$/u;

function isDiskValue(value: Expression, diskValues: ReadonlySet<string>): boolean {
  if (value.type === 'Identifier') {
    return diskValues.has(value.name);
  }

  return (
    value.type === 'ObjectExpression' &&
    value.properties.some((property) => {
      if (property.type === 'SpreadElement') {
        return false;
      }

      const key = property.key;

      return (
        (key.type === 'Identifier' && !property.computed && DISK_IDENTIFIER.test(key.name)) ||
        (key.type === 'Literal' && typeof key.value === 'string' && DISK_IDENTIFIER.test(key.value))
      );
    })
  );
}

function isConstDiskUpdate(expression: Expression, diskValues: ReadonlySet<string>): boolean {
  let query = expression.type === 'AwaitExpression' ? expression.argument : expression;
  let setsDisk = false;

  while (query.type === 'CallExpression' && query.callee.type === 'MemberExpression') {
    const property = query.callee.property;
    const [argument] = query.arguments;

    if (property.type === 'Identifier' && property.name === 'updateTable') {
      return (
        setsDisk &&
        argument?.type === 'Literal' &&
        typeof argument.value === 'string' &&
        /^(?:\w+\.)?imps(?: as \w+)?$/u.test(argument.value)
      );
    }

    if (
      property.type === 'Identifier' &&
      property.name === 'set' &&
      argument?.type === 'Identifier'
    ) {
      setsDisk ||= diskValues.has(argument.name);
    }

    query = query.callee.object;
  }

  return false;
}

const SQL_TOKEN =
  /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\w+|\S/gu;

export function hasSQLImpUpdate(sql: string, column: RegExp): boolean {
  const tokens = (sql.match(SQL_TOKEN) ?? []).filter(
    (token) => !token.startsWith('--') && !token.startsWith('/*'),
  );

  return tokens.some((token, index) => {
    if (token.toLowerCase() !== 'update') {
      return false;
    }

    let tableAt = tokens[index + 1]?.toLowerCase() === 'or' ? index + 3 : index + 1;

    if (tokens[tableAt + 1] === '.') {
      tableAt += 2;
    }

    if (parseSQLIdentifier(tokens[tableAt] ?? '') !== 'imps') {
      return false;
    }

    const setAt = tokens[tableAt + 1]?.toLowerCase() === 'as' ? tableAt + 3 : tableAt + 1;

    return (
      tokens[setAt]?.toLowerCase() === 'set' && hasSQLAssignments(tokens.slice(setAt + 1), column)
    );
  });
}

function parseSQLIdentifier(token: string): string {
  return token.replaceAll(/^['"`[]|['"`\]]$/gu, '').toLowerCase();
}

const SQL_SET_END = new Set([';', 'where', 'from', 'returning', 'order', 'limit']);

function hasSQLDiskUpdate(sql: string): boolean {
  return hasSQLImpUpdate(sql, DISK_IDENTIFIER);
}

function hasSQLAssignments(tokens: readonly string[], column: RegExp): boolean {
  let depth = 0;
  let leftAt: number | null = 0;

  for (const [index, token] of tokens.entries()) {
    if (token === '(') {
      depth += 1;
    } else if (token === ')') {
      depth -= 1;
    } else if (depth === 0) {
      if (SQL_SET_END.has(token.toLowerCase())) {
        return false;
      }

      if (token === ',') {
        leftAt = index + 1;
      } else if (token === '=' && leftAt !== null) {
        if (
          tokens
            .slice(leftAt, index)
            .some((identifier) => column.test(parseSQLIdentifier(identifier)))
        ) {
          return true;
        }

        leftAt = null;
      }
    }
  }

  return false;
}
