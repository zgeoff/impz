import { Visitor, parseSync } from 'oxc-parser';
import invariant from 'tiny-invariant';

const IMPORTS = new Map<string, readonly string[]>([
  ['@impz/api', ['parseImpRef']],
  ['@zgeoff/std', ['toSettledResult']],
  ['../features/commands/create-commands', ['createCommands']],
  ['../platform/db/read-imp-by-ref', ['readImpByRef']],
  ['../platform/db/require-live-caller', ['requireLiveCaller']],
  ['../platform/db/require-live-credential', ['requireLiveCredential']],
  ['../platform/errors/impd-error', ['isImpdError']],
  ['../services/access/auth/revocations', ['isCallerLive']],
  ['../services/access/check-access', ['checkAccess']],
  ['../services/access/principal/is-host-manager', ['isHostManager']],
  ['../services/access/principal/require-imp-change', ['requireImpChange']],
  ['../services/access/to-caller-error', ['toCallerError']],
  ['../vm/agent-client/send-files-write', ['sendFilesRemove', 'sendFilesWrite']],
  ['./programs/with-program-overrides', ['withProgramOverrides']],
]);

const BINDINGS = new Set([...IMPORTS.values()].flat());
const PORTS = new Set(['agent', 'programRuntime', 'sendToAgent']);

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export function omitCommandsRegistration(source: string, registered: boolean): string {
  const parsed = parseSync('create-parts.ts', source);

  invariant(parsed.errors.length === 0, 'Cannot read the daemon assembly.');

  const edits: Edit[] = [];

  const removed = new Set<string>();

  let registrations = 0;

  new Visitor({
    ImportDeclaration(node) {
      const names = IMPORTS.get(node.source.value);

      if (names === undefined) {
        return;
      }

      const discarded = node.specifiers.filter((item) => names.includes(item.local.name));

      for (const item of discarded) {
        invariant(!removed.has(item.local.name), `Duplicate Commands import: ${item.local.name}`);

        removed.add(item.local.name);
      }

      if (discarded.length === 0) {
        return;
      }

      const kept = node.specifiers.filter((item) => !discarded.includes(item));

      if (kept.length === 0) {
        invariant(source[node.end] === '\n');

        edits.push({ start: node.start, end: node.end + 1, text: '' });

        return;
      }

      const [first] = node.specifiers;
      const last = node.specifiers.at(-1);

      invariant(first !== undefined && last !== undefined);

      edits.push({
        start: first.start,
        end: last.end,
        text: kept.map((item) => source.slice(item.start, item.end)).join(', '),
      });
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

      edits.push({ start, end: node.end + 2, text: '' });
    },
  }).visit(parsed.program);

  invariant(registrations === (registered ? 1 : 0), 'Unexpected Commands registrations.');

  const expected = registered ? BINDINGS.size : 0;

  invariant(removed.size === expected, 'Unexpected Commands imports.');

  let result = source;

  for (const edit of edits.toSorted((left, right) => right.start - left.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }

  new Visitor({
    Identifier(node) {
      invariant(!BINDINGS.has(node.name), `Surviving Commands binding: ${node.name}`);
    },
    MemberExpression(node) {
      const isCore = node.object.type === 'Identifier' && node.object.name === 'core';

      if (isCore && !node.computed && node.property.type === 'Identifier') {
        invariant(
          !PORTS.has(node.property.name),
          `Surviving Commands driver: ${node.property.name}`,
        );
      }

      if (
        isCore &&
        node.computed &&
        node.property.type === 'Literal' &&
        typeof node.property.value === 'string'
      ) {
        invariant(
          !PORTS.has(node.property.value),
          `Surviving Commands driver: ${node.property.value}`,
        );
      }
    },
  }).visit(parseSync('create-parts.ts', result).program);

  return result;
}
