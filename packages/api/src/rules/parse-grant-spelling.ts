import { AccessGrantSchema } from '../schemas/access-grant-schema';
import type { AccessGrant } from '../schemas/access-grant-schema';
import { ScopeSchema } from '../schemas/scope-schema';

interface SelectorParts {
  projects: string[];
  owners: { iss: string; sub: string }[];
  labels: Record<string, string>;
  names: string[];
}

export type ParsedGrant =
  | { readonly grant: AccessGrant; readonly error?: undefined }
  | { readonly grant?: undefined; readonly error: string };

// A grant as people type it: `<scope>:<selector>`, where the selector is `all` or a comma list of
// `project=<name>` (`project=-` for no project), `label=<key>=<value>`, `name=<glob>` and
// `owner=<iss>|<sub>`. A repeated key adds to its list. It reads no `self` grant.
export function parseGrantSpelling(text: string): ParsedGrant {
  const colon = text.indexOf(':');
  const scope = ScopeSchema.safeParse(text.slice(0, colon));

  if (colon === -1 || !scope.success) {
    return { error: `${text} is not <scope>:<selector>, with scope read, exec or manage` };
  }

  const selector = text.slice(colon + 1).trim();

  if (selector === 'all') {
    return { grant: { scope: scope.data, on: 'all' } };
  }

  const parts: SelectorParts = { projects: [], owners: [], labels: {}, names: [] };

  for (const entry of selector.split(',').map((each) => each.trim())) {
    const failure = addEntry(parts, entry);

    if (failure !== null) {
      return { error: failure };
    }
  }

  const parsed = AccessGrantSchema.safeParse({
    scope: scope.data,
    on: {
      ...(parts.projects.length > 0 && { projects: parts.projects }),
      ...(parts.owners.length > 0 && { owners: parts.owners }),
      ...(Object.keys(parts.labels).length > 0 && { labels: parts.labels }),
      ...(parts.names.length > 0 && { names: parts.names }),
    },
  });

  return parsed.success
    ? { grant: parsed.data }
    : { error: `${text}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}` };
}

const SELECTOR_KEYS = 'project, label, name or owner';

function addEntry(parts: SelectorParts, entry: string): string | null {
  const equals = entry.indexOf('=');
  const key = entry.slice(0, equals);
  const value = entry.slice(equals + 1);

  if (equals === -1 || value === '') {
    return `${entry === '' ? 'an empty entry' : entry} is not <key>=<value> with a ${SELECTOR_KEYS}, or the selector all`;
  }

  if (key === 'project') {
    parts.projects.push(value);

    return null;
  }

  if (key === 'name') {
    parts.names.push(value);

    return null;
  }

  if (key === 'label') {
    const split = value.indexOf('=');

    if (split < 1 || split === value.length - 1) {
      return `${entry} is not label=<key>=<value>`;
    }

    parts.labels[value.slice(0, split)] = value.slice(split + 1);

    return null;
  }

  if (key === 'owner') {
    // an issuer rarely holds a pipe, and a subject such as auth0|123 may
    const bar = value.indexOf('|');

    if (bar < 1 || bar === value.length - 1) {
      return `${entry} is not owner=<iss>|<sub>`;
    }

    parts.owners.push({ iss: value.slice(0, bar), sub: value.slice(bar + 1) });

    return null;
  }

  return `${key} is not a selector key; use ${SELECTOR_KEYS}`;
}
