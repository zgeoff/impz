import { ScopeSchema, parseGrantSpelling } from '@impz/api';
import type { AccessGrant, Scope } from '@impz/api';
import { readText } from '../forms/read-text';

export type TokenInput =
  | { readonly name: string; readonly scope: Scope; readonly imps?: string[] }
  | { readonly name: string; readonly grants: AccessGrant[] };

// The token a form asks for. The scope and imps fields are the first grant, unless the scope is
// left empty, and each added row adds one. With no added row, the token is made from the scope and
// imps, as before grants.
export function readTokenInput(form: FormData): TokenInput {
  const name = readText(form, 'name') ?? '';
  const scope = readScope(form);
  const imps = readImpPatterns(form);

  const selectors = form
    .getAll('grant-selector')
    .map((value) => (typeof value === 'string' ? value.trim() : ''));

  const scopes = form
    .getAll('grant-scope')
    .map((value) => (typeof value === 'string' ? value : ''));

  if (selectors.length === 0) {
    if (scope === null) {
      throw new Error('choose a scope, or add a grant');
    }

    return { name, scope, ...(imps.length > 0 && { imps }) };
  }

  const first: AccessGrant[] =
    scope === null ? [] : [{ scope, on: imps.length === 0 ? 'all' : { names: imps } }];

  const added = selectors.map((selector, index) => {
    const parsed = parseGrantSpelling(`${scopes[index] ?? ''}:${selector}`);

    if (parsed.grant === undefined) {
      throw new Error(parsed.error);
    }

    return parsed.grant;
  });

  return { name, grants: [...first, ...added] };
}

// null when the form leaves the scope empty
function readScope(form: FormData): Scope | null {
  const scope = readText(form, 'scope');

  if (scope === undefined) {
    return null;
  }

  return ScopeSchema.options.find((each) => each === scope) ?? 'read';
}

interface HeldAccess {
  readonly scope: Scope;
  readonly imps: readonly string[] | null;
  readonly grants?: readonly AccessGrant[] | undefined;
}

// A token from before grants holds the one grant that its scope and imps make.
export function listTokenGrants(token: Readonly<HeldAccess>): readonly AccessGrant[] {
  return (
    token.grants ?? [
      { scope: token.scope, on: token.imps === null ? 'all' : { names: token.imps } },
    ]
  );
}

function readImpPatterns(form: FormData): string[] {
  return (readText(form, 'imps') ?? '')
    .split(',')
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern !== '');
}
