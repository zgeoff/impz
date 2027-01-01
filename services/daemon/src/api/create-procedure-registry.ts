import type { PublicPart, PublicProcedure, PublicProcedures } from '@impz/api/public';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ApiPart, PairedProcedure, ProcedureRegistry, ShowRefusal } from './types';

type Declarations = Readonly<Record<string, PublicPart>>;

export function createProcedureRegistry(
  declarations: Declarations,
  parts: readonly ApiPart[],
  owners: Readonly<Record<string, string>>,
  selection: 'all' | 'inner',
): ProcedureRegistry {
  const names = new Set<string>();

  const procedures: PairedProcedure[] = [];

  const refusals = new Map<string, ShowRefusal>();
  const paths = new Set<string>();

  for (const part of parts) {
    const name = part.name;

    invariant(!names.has(name), `Duplicate part: ${name}`);

    names.add(name);

    const declared = declarations[name];

    invariant(Object.hasOwn(declarations, name) && declared, `Unknown part: ${name}`);

    for (const hook of ['start', 'stop'] as const) {
      requireSameNames(
        `${name} ${hook} hook`,
        declared.hookCodes?.[hook] ?? [],
        part.hookCodes?.[hook] ?? [],
      );
    }

    requireSameNames(
      `${name} hooks`,
      Object.keys(declared.hookCodes ?? {}),
      Object.keys(part.hookCodes ?? {}),
    );

    requireSameNames(`${name} claim`, declared.claimCodes ?? [], part.claimCodes ?? []);

    const fields = Object.keys(declared.impFields ?? {});
    const hasReader = typeof part.impFields?.read === 'function';
    const hasPresenter = typeof part.impFields?.present === 'function';

    invariant(fields.length > 0 || part.impFields === undefined, `${name} unexpected field reader`);

    invariant(
      fields.length === 0 || hasReader || hasPresenter,
      `${name} missing field provider: ${fields.join(', ')}`,
    );

    invariant(
      !hasReader || !hasPresenter,
      `${name} multiple field providers: ${fields.join(', ')}`,
    );

    requireSameNames(`${name} imp field`, fields, part.impFields?.names ?? []);

    const tailored = listTailoredCodes(declared);

    requireSameNames(`${name} refusal`, tailored, Object.keys(part.refusals ?? {}));

    for (const code of tailored) {
      const show = part.refusals?.[code];

      invariant(
        typeof show === 'function' && !refusals.has(code),
        `${name} invalid refusal handler: ${code}`,
      );

      refusals.set(code, show);
    }

    pair(
      { owner: name, prefix: '' },
      declared.procedures ?? {},
      part.procedures ?? {},
      (procedure) => {
        const path = procedure.path;

        invariant(owners[path] === name && !paths.has(path), `${name} does not own ${path}`);

        paths.add(path);
        procedures.push(procedure);
      },
    );
  }

  if (selection === 'all') {
    requireSameNames('part', Object.keys(declarations), [...names]);
  }

  for (const [path, owner] of Object.entries(owners)) {
    invariant(
      (selection === 'inner' && !names.has(owner)) || paths.has(path),
      `${owner} missing handler: ${path}`,
    );
  }

  // nothing refuses with the codes of a hook that an absent part would run
  const tailored = new Set(
    Object.entries(declarations).flatMap(([name, part]) => {
      const hooks = names.has(name) ? [] : Object.values(part.hookCodes ?? {}).flat();

      return listTailoredCodes(part).filter((code) => !hooks.includes(code));
    }),
  );

  return { procedures, refusals, tailored };
}

function requireSameNames(
  label: string,
  expected: readonly string[],
  actual: readonly string[],
): void {
  const names = new Set(expected);

  invariant(names.size === expected.length, `${label} has duplicates in ${expected.join(', ')}`);

  for (const name of actual) {
    invariant(names.delete(name), `${label} unexpected or duplicate: ${name}`);
  }

  invariant(names.size === 0, `${label} missing: ${[...names].join(', ')}`);
}

function listTailoredCodes(declared: PublicPart): string[] {
  return Object.entries(declared.errors ?? {}).flatMap(([code, error]) =>
    error.tailor ? [code] : [],
  );
}

interface Branch {
  readonly owner: string;
  readonly prefix: string;
}

function pair(
  branch: Branch,
  declarations: PublicProcedures,
  handlers: object,
  add: (procedure: PairedProcedure) => void,
): void {
  const owner = branch.owner;
  const prefix = branch.prefix;

  invariant(
    isRecord(handlers) && !Array.isArray(handlers),
    `${owner} expected a handler tree at ${prefix}`,
  );

  requireSameNames(
    `${owner} procedure ${prefix}`,
    Object.keys(declarations),
    Object.keys(handlers),
  );

  for (const [key, declaration] of Object.entries(declarations)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const handle = handlers[key];

    if (isProcedure(declaration)) {
      invariant(isHandler(handle), `${owner} missing handler at ${path}`);
      add({ path, declaration, handle });
    } else {
      invariant(isRecord(handle), `${owner} expected a branch at ${path}`);
      pair({ owner, prefix: path }, declaration, handle, add);
    }
  }
}

function isProcedure(node: PublicProcedures | PublicProcedure): node is PublicProcedure {
  return 'rules' in node && 'input' in node && 'output' in node && 'access' in node.rules;
}

function isHandler(value: unknown): value is PairedProcedure['handle'] {
  return typeof value === 'function';
}
