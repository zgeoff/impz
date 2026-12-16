import type { JsonValue } from './json-value';

// RFC 8785 text. A JS object lists integer-like keys first and in numeric order, so the text is
// built by hand: sorting the keys and handing them to `JSON.stringify` would put "2" before "10".
export function toCanonicalJson(value: JsonValue): string {
  if (isJsonArray(value)) {
    return `[${value.map((item) => toCanonicalJson(item)).join(',')}]`;
  }

  if (typeof value === 'object' && value !== null) {
    // the default sort compares UTF-16 code units, the order that RFC 8785 asks for
    const members = Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${toCanonicalJson(value[key] ?? null)}`);

    return `{${members.join(',')}}`;
  }

  return JSON.stringify(value);
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}
