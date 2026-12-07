import { NameSchema, parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';

// The guard stops an agent's mistakes, not an attack: the security boundary is
// the token's scope, which impd enforces.
export interface ImpGuard {
  // `reference` is an imp ID, a name or project/name, as a tool call spells it
  readonly isAllowed: (reference: string) => boolean;

  // An imp as a list or an event shows it. A project of undefined is one the reader could not
  // find, which no allowed project/name reaches.
  readonly isListed: (imp: Readonly<ListedImp>) => boolean;
  readonly require: (reference: string) => void;
  readonly pickNewName: () => string | null;
  readonly summary: string;
}

export interface ListedImp {
  readonly id: string | null;
  readonly project: string | null | undefined;
  readonly name: string;
}

export interface GuardOptions {
  readonly prefix?: string;
  readonly allow?: readonly string[];
  readonly all?: boolean;
}

export class GuardError extends Error {
  override name = 'GuardError';
}

const SUFFIX_LENGTH = 8;
const SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

// The longest imp name the API accepts.
const MAX_NAME_LENGTH = 31;

export function buildImpGuard(options: Readonly<GuardOptions>): ImpGuard {
  const prefix = options.prefix ?? '';
  const entries = options.allow ?? [];
  const all = options.all === true;

  if (all && (prefix !== '' || entries.length > 0)) {
    throw new GuardError('--all allows every imp; leave out --prefix and --allow');
  }

  if (!all && prefix === '' && entries.length === 0) {
    throw new GuardError('choose the imps this server may touch: --prefix, --allow or --all');
  }

  checkPrefix(prefix);

  const allowed: ImpRef[] = entries.map((entry) => {
    const ref = parseImpRef(entry);

    if (ref === null) {
      throw new GuardError(`--allow: ${entry} is not an imp ID, name or project/name`);
    }

    return ref;
  });

  const summary = formatGuard(all, prefix, entries);
  const isPrefixed = (name: string): boolean => prefix !== '' && name.startsWith(prefix);

  // The prefix limits the plain name, in any project. An ID names no plain name, and a plain name
  // allowed here names the imp with no project, so each is allowed as spelled.
  const isAllowed = (reference: string): boolean => {
    const ref = parseImpRef(reference);

    if (all) {
      return true;
    }

    if (ref === null) {
      return false;
    }

    return (
      allowed.some((held) => isSameRef(held, ref)) || (ref.kind === 'name' && isPrefixed(ref.name))
    );
  };

  const isListed = (imp: Readonly<ListedImp>): boolean =>
    all ||
    isPrefixed(imp.name) ||
    allowed.some((held) =>
      held.kind === 'id'
        ? held.id === imp.id
        : held.project === imp.project && held.name === imp.name,
    );

  return {
    isAllowed,
    isListed,
    require: (reference) => {
      if (!isAllowed(reference)) {
        throw new GuardError(`imp ${reference} is outside this server's guard: ${summary}`);
      }
    },
    pickNewName: () => {
      if (prefix !== '') {
        return `${prefix}${buildSuffix()}`;
      }

      if (all) {
        return null;
      }

      throw new GuardError(`give a name: ${summary}`);
    },
    summary,
  };
}

function isSameRef(first: Readonly<ImpRef>, second: Readonly<ImpRef>): boolean {
  if (first.kind === 'id') {
    return second.kind === 'id' && second.id === first.id;
  }

  return second.kind === 'name' && second.project === first.project && second.name === first.name;
}

function checkPrefix(prefix: string): void {
  if (prefix === '') {
    return;
  }

  const sample = `${prefix}${'a'.repeat(SUFFIX_LENGTH)}`;

  if (sample.length > MAX_NAME_LENGTH || !NameSchema.safeParse(sample).success) {
    throw new GuardError(
      `--prefix ${prefix}: must start with a lowercase letter, hold only lowercase letters, digits and hyphens, and be at most ${String(MAX_NAME_LENGTH - SUFFIX_LENGTH)} characters`,
    );
  }
}

function formatGuard(all: boolean, prefix: string, allow: readonly string[]): string {
  if (all) {
    return 'every imp';
  }

  const parts = [
    ...(prefix === '' ? [] : [`imps named ${prefix}*`]),
    ...(allow.length === 0 ? [] : [`the imps ${allow.join(', ')}`]),
  ];

  return parts.join(' and ');
}

function buildSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SUFFIX_LENGTH));

  return Array.from(bytes, (byte) => SUFFIX_ALPHABET[byte % SUFFIX_ALPHABET.length]).join('');
}

export function createPatternGuard(patterns: readonly string[] | null): ImpGuard {
  if (patterns === null) {
    return buildImpGuard({ all: true });
  }

  const summary = `imps matching ${patterns.join(', ')}`;
  const prefix = readPrefix(patterns);

  return {
    isAllowed: () => true,
    isListed: () => true,
    require: () => {},
    pickNewName: () => {
      if (prefix === null) {
        throw new GuardError(
          `this token may touch only ${summary}, so give the new imp a name that matches`,
        );
      }

      return `${prefix}${buildSuffix()}`;
    },
    summary,
  };
}

function readPrefix(patterns: readonly string[]): string | null {
  const [pattern] = patterns;

  if (patterns.length !== 1 || pattern === undefined || !pattern.endsWith('*')) {
    return null;
  }

  const prefix = pattern.slice(0, -1);
  const sample = `${prefix}${'a'.repeat(SUFFIX_LENGTH)}`;

  if (prefix.includes('*') || sample.length > MAX_NAME_LENGTH) {
    return null;
  }

  return NameSchema.safeParse(sample).success ? prefix : null;
}
