import { Visitor, parseSync } from 'oxc-parser';
import type { Span } from 'oxc-parser';
import invariant from 'tiny-invariant';

const FEATURE_PATH = '../features/events-and-operations/';
const WIRING_PATH = './wire-event-and-operation-deps';
const FACTORY = 'createEventsAndOperations';
const DEPS = 'EventAndOperationDeps';

const BINDINGS = new Set([FACTORY, DEPS, 'wireEventAndOperationDeps']);

// Takes the feature's imports, its type and its place in the part list out of the source of
// create-parts.ts.
export function omitEventsRegistration(source: string): string {
  const parsed = parseSync('create-parts.ts', source);

  invariant(parsed.errors.length === 0, 'Cannot read the daemon assembly.');

  const spans: Span[] = [];
  const found = { imports: 0, types: 0, registrations: 0 };

  new Visitor({
    ImportDeclaration(node) {
      if (node.source.value.startsWith(FEATURE_PATH) || node.source.value === WIRING_PATH) {
        found.imports += 1;

        spans.push(node);
      }
    },
    ExportNamedDeclaration(node) {
      if (
        node.declaration?.type === 'TSTypeAliasDeclaration' &&
        node.declaration.id.name === DEPS
      ) {
        found.types += 1;

        spans.push(node);
      }
    },
    CallExpression(node) {
      if (node.callee.type === 'Identifier' && node.callee.name === FACTORY) {
        found.registrations += 1;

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
      invariant(!BINDINGS.has(node.name), `Surviving Events and operations binding: ${node.name}`);
    },
  }).visit(parseSync('create-parts.ts', result).program);

  return result;
}
