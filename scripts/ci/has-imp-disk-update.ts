import { Visitor, parseSync } from 'oxc-parser';

const DISK_COLUMN = /\b(?:disk_bytes|disk_grow_pending|disk_changed_at_ms)\b/iu;

// The schema types cover Kysely updates. Check literal SQL separately.
export function hasImpDiskUpdate(file: string, source: string): boolean {
  if (!DISK_COLUMN.test(source)) {
    return false;
  }

  let found = false;

  const visitor = new Visitor({
    TemplateLiteral(node) {
      found ||= hasSQLDiskUpdate(node.quasis.map((part) => part.value.raw).join('?'));
    },
    Literal(node) {
      found ||= typeof node.value === 'string' && hasSQLDiskUpdate(node.value);
    },
  });

  visitor.visit(parseSync(file, source).program);

  return found;
}

const SQL_TOKEN =
  /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\w+|\S/gu;

function hasSQLDiskUpdate(sql: string): boolean {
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

    return tokens[setAt]?.toLowerCase() === 'set' && hasSQLDiskAssignments(tokens.slice(setAt + 1));
  });
}

function parseSQLIdentifier(token: string): string {
  return token.replaceAll(/^['"`[]|['"`\]]$/gu, '').toLowerCase();
}

const SQL_SET_END = new Set([';', 'where', 'from', 'returning', 'order', 'limit']);

const DISK_IDENTIFIER = /^(?:disk_bytes|disk_grow_pending|disk_changed_at_ms)$/u;

function hasSQLDiskAssignments(tokens: readonly string[]): boolean {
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
            .some((column) => DISK_IDENTIFIER.test(parseSQLIdentifier(column)))
        ) {
          return true;
        }

        leftAt = null;
      }
    }
  }

  return false;
}
