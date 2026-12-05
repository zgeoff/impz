import { NameSchema, hasScope } from '@impz/api';
import type { AccessGrant, Scope } from '@impz/api';

// The guard stops an agent's mistakes, not an attack: the security boundary is
// the token's scope, which impd enforces.
export interface ImpGuard {
  readonly isAllowed: (name: string) => boolean;
  readonly require: (name: string) => void;
  readonly pickNewName: () => string | null;
  readonly summary: string;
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

  const allow = new Set(options.allow);

  const all = options.all === true;

  if (all && (prefix !== '' || allow.size > 0)) {
    throw new GuardError('--all allows every imp; leave out --prefix and --allow');
  }

  if (!all && prefix === '' && allow.size === 0) {
    throw new GuardError('choose the imps this server may touch: --prefix, --allow or --all');
  }

  checkPrefix(prefix);

  for (const name of allow) {
    if (!NameSchema.safeParse(name).success) {
      throw new GuardError(`--allow: ${name} is not a valid imp name`);
    }
  }

  const summary = formatGuard(all, prefix, [...allow]);

  const isAllowed = (name: string): boolean =>
    all || allow.has(name) || (prefix !== '' && name.startsWith(prefix));

  return {
    isAllowed,
    require: (name) => {
      if (!isAllowed(name)) {
        throw new GuardError(`imp ${name} is outside this server's guard: ${summary}`);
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

// The highest scope among the grants, or null for none.
export function pickHighestScope(grants: readonly AccessGrant[]): Scope | null {
  return grants.reduce<Scope | null>(
    (highest, grant) =>
      highest === null || (hasScope(grant.scope, highest) && grant.scope !== highest)
        ? grant.scope
        : highest,
    null,
  );
}

// A caller's grants as a guard. Only a grant that reaches `manage` can create an imp, so the new
// name comes from those grants, or from every grant when none reaches `manage`. An `'all'` grant
// limits nothing; any selector but names-only offers no new name.
export function createGrantGuard(grants: readonly AccessGrant[]): ImpGuard {
  const managing = grants.filter((grant) => hasScope(grant.scope, 'manage'));
  const namers = managing.length > 0 ? managing : grants;
  const creating = createGrantNaming(namers);
  const reaching = createGrantNaming(grants);

  return {
    isAllowed: () => true,
    require: () => {},
    pickNewName: creating.pickNewName,
    summary: reaching.summary,
  };
}

function createGrantNaming(
  grants: readonly AccessGrant[],
): Pick<ImpGuard, 'pickNewName' | 'summary'> {
  if (grants.some((grant) => grant.on === 'all')) {
    return createPatternGuard(null);
  }

  const selectors = grants.flatMap((grant) =>
    grant.on === 'all' || grant.on === 'self' ? [] : [grant.on],
  );

  const isNamesOnly = (selector: (typeof selectors)[number]): boolean =>
    selector.projects === undefined &&
    selector.owners === undefined &&
    selector.labels === undefined;

  if (selectors.length > 0 && selectors.every((selector) => isNamesOnly(selector))) {
    return createPatternGuard(selectors.flatMap((selector) => selector.names ?? []));
  }

  const summary = 'the imps its grants reach';

  return {
    pickNewName: () => {
      throw new GuardError(`this caller may touch only ${summary}, so give the new imp a name`);
    },
    summary,
  };
}
