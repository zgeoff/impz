import type { AccessGrant } from '../schemas/access-grant-schema';
import { NewTokenGrantSchema } from '../schemas/new-token-grant-schema';
import { ScopeSchema } from '../schemas/scope-schema';

interface SelectorParts {
  projects: string[];
  owners: { iss: string; sub: string }[];
  labels: Map<string, string>;
  names: string[];
}

export type ParsedGrant =
  | { readonly grant: AccessGrant; readonly error?: undefined }
  | { readonly grant?: undefined; readonly error: string };

// A grant as people type it: `<scope>:<selector>`, where the selector is `all`, `{}`, or a comma
// list of `project=<name>`, `label=<key>=<value>`, `name=<glob>` and `owner=<iss>|<sub>`. A
// backslash escapes a comma, a backslash, and in an issuer a pipe. It reads no `self` grant.
export function parseGrantSpelling(text: string): ParsedGrant {
  const colon = text.indexOf(':');
  const scope = ScopeSchema.safeParse(text.slice(0, colon));

  if (colon === -1 || !scope.success) {
    return { error: `${text} is not <scope>:<selector>, with scope read, exec or manage` };
  }

  const selector = text.slice(colon + 1);

  if (selector.trim() === 'all') {
    return { grant: { scope: scope.data, on: 'all' } };
  }

  if (selector.trim() === '{}') {
    return { grant: { scope: scope.data, on: {} } };
  }

  const parts: SelectorParts = { projects: [], owners: [], labels: new Map(), names: [] };

  for (const entry of splitEntries(selector)) {
    const failure = addEntry(parts, entry);

    if (failure !== null) {
      return { error: failure };
    }
  }

  const parsed = NewTokenGrantSchema.safeParse({
    scope: scope.data,
    on: {
      ...(parts.projects.length > 0 && { projects: parts.projects }),
      ...(parts.owners.length > 0 && { owners: parts.owners }),
      ...(parts.labels.size > 0 && { labels: Object.fromEntries(parts.labels) }),
      ...(parts.names.length > 0 && { names: parts.names }),
    },
  });

  return parsed.success
    ? { grant: parsed.data }
    : { error: `${text}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}` };
}

// Splits at each comma that no backslash escapes, and keeps the escapes for the entry to read.
function splitEntries(selector: string): string[] {
  const entries: string[] = [];
  let current = '';

  for (let index = 0; index < selector.length; index += 1) {
    const char = selector.charAt(index);

    if (char === '\\' && index + 1 < selector.length) {
      current += char + selector.charAt(index + 1);
      index += 1;
    } else if (char === ',') {
      entries.push(trimEntry(current));

      current = '';
    } else {
      current += char;
    }
  }

  entries.push(trimEntry(current));

  return entries;
}

// Trims the whitespace around an entry, but keeps a trailing whitespace character that a backslash
// escapes: an owner subject may end in one.
function trimEntry(entry: string): string {
  let end = entry.length;

  while (end > 0 && /\s/u.test(entry.charAt(end - 1)) && !isEscaped(entry, end - 1)) {
    end -= 1;
  }

  return entry.slice(0, end).trimStart();
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;

  while (index - slashes > 0 && text.charAt(index - slashes - 1) === '\\') {
    slashes += 1;
  }

  return slashes % 2 === 1;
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

    const labelKey = value.slice(0, split);

    if (labelKey === '__proto__') {
      return `${entry} is not a label key: __proto__ is reserved`;
    }

    const labelValue = value.slice(split + 1);

    if (parts.labels.has(labelKey)) {
      return `${entry} repeats label ${labelKey}; a label key holds one value, given once`;
    }

    parts.labels.set(labelKey, labelValue);

    return null;
  }

  if (key === 'owner') {
    const bar = pickBarIndex(value);

    if (bar < 1 || bar === value.length - 1) {
      return `${entry} is not owner=<iss>|<sub>`;
    }

    parts.owners.push({ iss: unescape(value.slice(0, bar)), sub: unescape(value.slice(bar + 1)) });

    return null;
  }

  return `${key} is not a selector key; use ${SELECTOR_KEYS}`;
}

// The first pipe that no backslash escapes
function pickBarIndex(text: string): number {
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);

    if (char === '\\') {
      index += 1;
    } else if (char === '|') {
      return index;
    }
  }

  return -1;
}

function unescape(text: string): string {
  return text.replaceAll(/\\(?<char>[\s\S])/gu, '$<char>');
}
