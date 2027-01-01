import type { JsonValue } from '@impz/durable';
import * as z from 'zod';

const JSON_SCHEMA = z.json();

export function toJsonValue(value: unknown): JsonValue {
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON drops a field that holds undefined, which the JSON type has no room for; structuredClone keeps it
  return JSON_SCHEMA.parse(JSON.parse(JSON.stringify(value)));
}
