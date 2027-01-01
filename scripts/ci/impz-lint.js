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
  'capture',
  'checkpoint',
  'egress',
  'exposure',
  'grant',
  'guest',
  'image',
  'imp',
  'issuer',
  'lease',
  'move',
  'principal',
  'slot',
  'template',
  'ticket',
  'vm',
]);

// Impd's one database, its queries and its transactions carry the product's name. A guest's
// architecture is the host's own, and JavaScript has a type for the strings of a template literal.
const PLATFORM_NAME =
  /Imp(?=(?:Database|Queries|Transaction)$)|guest(?=-?arch\b)|Template(?=StringsArray$)/giu;

// a word of a camelCase, snake_case or kebab-case name
const WORD = /[A-Z]+s?(?![a-z])|[A-Z]?[a-z\d]+/gu;

// the kind of a stored operation or an event, such as imp.restart or artifact-create
const STORED_KIND = /^[a-z]\w*(?:[.-]\w+)+$/u;

// a hint of what to run, which only the part behind the command can give
const CLI_COMMAND = /\bimpz [a-z]+/u;

const TABLE_CALLS = new Set([
  'crossJoin',
  'deleteFrom',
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
]);

const SQL_START = /^\s*(?:alter|create|delete|drop|insert|replace|select|update|with)\b/iu;

// the table that a piece of raw SQL reads or writes
const SQL_TABLE = /\b(?:from|into|join|table|update)\s+["`]?(?<table>\w+)/giu;

const platformNames = {
  meta: {
    type: 'problem',
    messages: {
      name: 'platform knows nothing about imps or parts, and this names {{name}}. Put it in the folder of the part that owns it: docs/design/core/features-and-wiring.md#the-bottom-layer',
      json: 'This rule can’t read a JSON file, so platform imports none. Put the data in TypeScript, or in the folder of the part that owns it.',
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

    const checkText = (node, text) => {
      if (STORED_KIND.test(text)) {
        checkName(node, text);
      }

      const command = CLI_COMMAND.exec(text)?.[0];

      if (command !== undefined) {
        context.report({ node, messageId: 'name', data: { name: `the command ${command}` } });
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

    const checkSQL = (node, text) => {
      for (const match of text.matchAll(SQL_TABLE)) {
        checkTable(node, match.groups.table.toLowerCase());
      }
    };

    // the keys in DB['imps'] and Pick<DB, 'imps' | 'events'>
    const checkTypeKeys = (source, keys) => {
      if (source.type !== 'TSTypeReference' || source.typeName.name !== 'DB') {
        return;
      }

      for (const key of keys.type === 'TSUnionType' ? keys.types : [keys]) {
        if (key.type === 'TSLiteralType') {
          checkTable(key, key.literal.value);
        }
      }
    };

    return {
      Program(node) {
        checkName(node, context.filename.split('/services/daemon/src/platform/').at(-1));
      },
      Identifier(node) {
        checkName(node, node.name);
      },
      ImportDeclaration(node) {
        if (node.source.value.endsWith('.json')) {
          context.report({ node, messageId: 'json' });
        }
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
      Literal(node) {
        // the visitor of a property checks each word that is a key
        const isKey = node.parent.type === 'Property' && node.parent.key === node;

        if (typeof node.value === 'string') {
          if (!isKey) {
            checkText(node, node.value);
          }

          if (SQL_START.test(node.value)) {
            checkSQL(node, node.value);
          }
        }
      },
      Property(node) {
        if (node.key.type === 'Literal' && typeof node.key.value === 'string') {
          checkName(node, node.key.value);
        }
      },
      TSIndexedAccessType(node) {
        checkTypeKeys(node.objectType, node.indexType);
      },
      TSTypeReference(node) {
        const [source, keys] = node.typeArguments?.params ?? [];

        if (source !== undefined && keys !== undefined) {
          checkTypeKeys(source, keys);
        }
      },
      TemplateLiteral(node) {
        for (const quasi of node.quasis) {
          checkText(quasi, quasi.value.cooked ?? '');
        }

        const isTagged = node.parent.type === 'TaggedTemplateExpression';

        if (isTagged || SQL_START.test(node.quasis[0].value.cooked ?? '')) {
          for (const quasi of node.quasis) {
            checkSQL(quasi, quasi.value.cooked ?? '');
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
  const words = name.replaceAll(PLATFORM_NAME, '').match(WORD) ?? [];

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
