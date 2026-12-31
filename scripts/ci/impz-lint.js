import { readFileSync } from 'node:fs';

const routeCaller = {
  meta: {
    type: 'problem',
    messages: { caller: 'Use the request caller’s access check for imp writes.' },
    schema: [],
  },
  create(context) {
    return {
      Literal(node) {
        if (node.value === 'impd') {
          context.report({ node, messageId: 'caller' });
        }
      },
      TemplateLiteral(node) {
        if (node.expressions.length === 0 && node.quasis[0]?.value.cooked === 'impd') {
          context.report({ node, messageId: 'caller' });
        }
      },
    };
  },
};

// the nouns of an imp and of the parts, each also refused as a plural
const PART_NOUNS = new Set([
  'artifact',
  'backup',
  'broker',
  'checkpoint',
  'egress',
  'exposure',
  'grant',
  'image',
  'imp',
  'issuer',
  'lease',
  'principal',
  'slot',
  'ticket',
  'vm',
]);

// impd's one database, its queries and its transactions carry the product's name
const DATABASE_NAME = /Imp(?=Database|Queries|Transaction)/gu;

// a word of a camelCase, snake_case or kebab-case name
const WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z\d]+/gu;

const TABLE_CALLS = new Set([
  'crossJoin',
  'deleteFrom',
  'from',
  'fullJoin',
  'innerJoin',
  'insertInto',
  'leftJoin',
  'mergeInto',
  'replaceInto',
  'rightJoin',
  'selectFrom',
  'table',
  'updateTable',
  'using',
]);

const platformNames = {
  meta: {
    type: 'problem',
    messages: {
      name: 'platform knows nothing about imps or parts, and this names {{name}}. Put it in the folder of the part that owns it: docs/design/core/features-and-wiring.md#the-bottom-layer',
    },
    schema: [],
  },
  create(context) {
    let tables;

    const checkName = (node, name) => {
      if (hasPartNoun(name)) {
        context.report({ node, messageId: 'name', data: { name } });
      }
    };

    const checkTable = (node, value) => {
      const name = typeof value === 'string' ? value.trim().split(/\s/u, 1)[0] : undefined;

      if (name === undefined) {
        return;
      }

      tables ??= readPartTables(context.filename);

      if (tables.has(name)) {
        context.report({ node, messageId: 'name', data: { name: `the table ${name}` } });
      }
    };

    return {
      Program(node) {
        checkName(node, context.filename.split('/services/daemon/src/platform/').at(-1));
      },
      Identifier(node) {
        checkName(node, node.name);
      },
      CallExpression(node) {
        const callee = node.callee;

        if (callee.type !== 'MemberExpression' || !TABLE_CALLS.has(callee.property.name)) {
          return;
        }

        const [first] = node.arguments;
        const named = first?.type === 'ArrayExpression' ? first.elements : [first];

        for (const element of named) {
          if (element?.type === 'Literal') {
            checkTable(element, element.value);
          }
        }
      },
      TSIndexedAccessType(node) {
        if (node.indexType.type === 'TSLiteralType') {
          checkTable(node, node.indexType.literal.value);
        }
      },
      TaggedTemplateExpression(node) {
        if (node.tag.type !== 'Identifier' || node.tag.name !== 'sql') {
          return;
        }

        for (const quasi of node.quasi.quasis) {
          for (const word of (quasi.value.cooked ?? '').split(/\W+/u)) {
            checkTable(quasi, word);
          }
        }
      },
    };
  },
};

const impzLint = {
  meta: { name: 'impz' },
  rules: { 'platform-names': platformNames, 'route-caller': routeCaller },
};

export default impzLint;

function hasPartNoun(name) {
  const words = name.replaceAll(DATABASE_NAME, '').match(WORD) ?? [];

  return words
    .map((word) => word.toLowerCase())
    .some((word) => PART_NOUNS.has(word) || PART_NOUNS.has(word.replace(/s$/u, '')));
}

// The generated row types list every table, and platform owns only the ones of the migrator.
function readPartTables(file) {
  const platform = '/services/daemon/src/platform/';
  const root = file.slice(0, file.lastIndexOf(platform));
  const source = readFileSync(`${root}${platform}db/db.ts`, 'utf8');
  const fields = /export interface DB \{(?<fields>[^}]*)\}/u.exec(source)?.groups?.fields;

  if (fields === undefined) {
    throw new Error('platform/db/db.ts has no DB interface to read the tables from');
  }

  return new Set(
    [...fields.matchAll(/^\s*(?<name>\w+):/gmu)]
      .map((match) => match.groups.name)
      .filter((name) => !name.startsWith('kysely_')),
  );
}
