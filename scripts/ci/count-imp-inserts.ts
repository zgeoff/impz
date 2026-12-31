import { Visitor, parseSync } from 'oxc-parser';

const WRITERS = new Set(['insertInto', 'replaceInto']);

const TABLE = /^(?:\w+\.)?imps(?: as \w+)?$/u;

// Counts the places in the code that make a row of imps, in Kysely calls and in literal SQL.
export function countImpInserts(file: string, source: string): number {
  if (!/\bimps\b/iu.test(source)) {
    return 0;
  }

  let count = 0;

  const visitor = new Visitor({
    CallExpression(node) {
      const callee = node.callee;
      const [table] = node.arguments;

      if (
        callee.type === 'MemberExpression' &&
        callee.property.type === 'Identifier' &&
        WRITERS.has(callee.property.name) &&
        table?.type === 'Literal' &&
        typeof table.value === 'string' &&
        TABLE.test(table.value)
      ) {
        count += 1;
      }
    },
    TemplateLiteral(node) {
      count += countSQLInserts(node.quasis.map((part) => part.value.raw).join('?'));
    },
    Literal(node) {
      count += typeof node.value === 'string' ? countSQLInserts(node.value) : 0;
    },
  });

  visitor.visit(parseSync(file, source).program);

  return count;
}

const SQL_INSERT =
  /\b(?:insert(?:\s+or\s+\w+)?|replace)\s+into\s+(?:["`[]?\w+["`\]]?\s*\.\s*)?["`[]?imps\b/giu;

function countSQLInserts(sql: string): number {
  return sql.match(SQL_INSERT)?.length ?? 0;
}
