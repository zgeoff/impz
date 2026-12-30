import { Visitor, parseSync } from 'oxc-parser';
import type { Span } from 'oxc-parser';
import invariant from 'tiny-invariant';

const FEATURE = 'events-and-operations';
const FEATURE_PATH = `../features/${FEATURE}/`;
const FACTORY = 'assembleEventsAndOperations';
const FOLDER = 'eventFolder';
const DEPS = 'EventAndOperationDeps';
const WIRING_FIELD = 'governed';

const HELPERS = new Set([
  'isOperationVisible',
  'listCallerImps',
  'makeImpFieldReader',
  'requireAllowed',
]);

// Takes the feature's imports, its wiring types, its assembly, its place in the part list and its
// folder check out of the source of create-parts.ts.
export function omitEventsRegistration(source: string): string {
  const parsed = parseSync('create-parts.ts', source);

  invariant(parsed.errors.length === 0, 'Cannot read the daemon assembly.');

  const spans: Span[] = [];

  const found = {
    imports: 0,
    fields: 0,
    imps: 0,
    assemblies: 0,
    registrations: 0,
    folders: 0,
    checks: 0,
  };

  new Visitor({
    ImportDeclaration(node) {
      const isHelper =
        node.specifiers.length > 0 && node.specifiers.every((item) => HELPERS.has(item.local.name));

      if (node.source.value.startsWith(FEATURE_PATH) || isHelper) {
        found.imports += 1;

        spans.push(node);
      }
    },
    TSPropertySignature(node) {
      if (node.key.type === 'Identifier' && node.key.name === WIRING_FIELD) {
        found.fields += 1;

        spans.push(node);
      }
    },
    TSIntersectionType(node) {
      for (const [index, type] of node.types.entries()) {
        const next = node.types[index + 1];

        if (source.slice(type.start, type.end) === `${DEPS}['imps']` && next !== undefined) {
          found.imps += 1;

          spans.push({ start: type.start, end: next.start });
        }
      }
    },
    FunctionDeclaration(node) {
      if (node.id?.name === FACTORY) {
        found.assemblies += 1;

        spans.push(node);
      }
    },
    CallExpression(node) {
      if (node.callee.type === 'Identifier' && node.callee.name === FACTORY) {
        found.registrations += 1;

        spans.push(node);
      }
    },
    Property(node) {
      if (node.key.type === 'Literal' && node.key.value === FEATURE) {
        found.folders += 1;

        spans.push(node);
      }
    },
    ExpressionStatement(node) {
      if (source.slice(node.start, node.end).startsWith(`invariant(${FOLDER} `)) {
        found.checks += 1;

        spans.push(node);
      }
    },
  }).visit(parsed.program);

  const { imports, ...rest } = found;

  invariant(imports > 0, 'The assembly does not import Events and operations.');

  invariant(
    Object.values(rest).every((count) => count === 1),
    `Unexpected Events and operations registration: ${JSON.stringify(rest)}`,
  );

  let result = source;

  for (const span of spans.toSorted((left, right) => right.start - left.start)) {
    const end = source[span.end] === ',' ? span.end + 1 : span.end;

    result = result.slice(0, span.start) + result.slice(end);
  }

  new Visitor({
    Identifier(node) {
      invariant(
        !HELPERS.has(node.name) &&
          ![FACTORY, FOLDER, DEPS, 'createEventsAndOperations'].includes(node.name),
        `Surviving Events and operations binding: ${node.name}`,
      );
    },
  }).visit(parseSync('create-parts.ts', result).program);

  return result;
}
