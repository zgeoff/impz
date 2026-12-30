import { Visitor, parseSync } from 'oxc-parser';
import type { Span } from 'oxc-parser';
import invariant from 'tiny-invariant';

const FEATURE = 'events-and-operations';
const IMPORT = `../features/${FEATURE}/create-${FEATURE}`;
const FACTORY = 'assembleEventsAndOperations';
const FOLDER = 'eventFolder';

// Takes the feature's imports, its assembly, its place in the part list and its folder check out of
// the source of create-parts.ts.
export function omitEventsRegistration(source: string): string {
  const parsed = parseSync('create-parts.ts', source);

  invariant(parsed.errors.length === 0, 'Cannot read the daemon assembly.');

  const spans: Span[] = [];
  const found = { imports: 0, assemblies: 0, registrations: 0, folders: 0, checks: 0 };

  new Visitor({
    ImportDeclaration(node) {
      if (node.source.value === IMPORT) {
        found.imports += 1;

        spans.push(node);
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
        ![FACTORY, FOLDER, 'createEventsAndOperations'].includes(node.name),
        `Surviving Events and operations binding: ${node.name}`,
      );
    },
  }).visit(parseSync('create-parts.ts', result).program);

  return result;
}
