import type { AccessGrant } from '../schemas/access-grant-schema';

// A grant in the spelling that parseGrantSpelling reads; a `self` grant, which a token never holds,
// prints as `<scope>:self`.
export function formatGrantSpelling(grant: Readonly<AccessGrant>): string {
  if (grant.on === 'all' || grant.on === 'self') {
    return `${grant.scope}:${grant.on}`;
  }

  const selector = grant.on;

  const entries = [
    ...(selector.projects ?? []).map((project) => `project=${project}`),
    ...Object.entries(selector.labels ?? {}).map(([key, value]) => `label=${key}=${value}`),
    ...(selector.names ?? []).map((name) => `name=${name}`),
    ...(selector.owners ?? []).map(
      (owner) =>
        `owner=${escapeText(owner.iss, /[\\,|]/gu)}|${escapeEnd(escapeText(owner.sub, /[\\,]/gu))}`,
    ),
  ];

  return `${grant.scope}:${entries.length === 0 ? '{}' : entries.join(',')}`;
}

function escapeText(text: string, special: RegExp): string {
  return text.replaceAll(special, String.raw`\$&`);
}

// The parser trims an entry, so a trailing whitespace character needs its own escape to survive.
function escapeEnd(text: string): string {
  return text.replace(/\s$/u, String.raw`\$&`);
}
