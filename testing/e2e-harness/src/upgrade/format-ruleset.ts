import { isRecord } from '@zgeoff/std';
import * as z from 'zod';

const RowSchema = z.record(z.string(), z.unknown());
const RulesetSchema = z.object({ nftables: z.array(RowSchema) });

// a named set lists its elements under the first key, and a set inside a rule under the second
const UNORDERED_KEYS = new Set(['elem', 'set']);

// Prints the output of `nft --json list ruleset` one entry to a line, so two hosts with the same
// rules print the same text. The order of rules decides what they do, and the order of a set's
// elements does not. Handles and counts are new on each host.
export function formatRuleset(json: string): string {
  const ruleset = RulesetSchema.parse(JSON.parse(json));
  const entries = ruleset.nftables.filter((entry) => !Object.hasOwn(entry, 'metainfo'));
  const tables = Map.groupBy(entries, readTable);

  return [...tables.keys()]
    .toSorted()
    .flatMap((name) => tables.get(name) ?? [])
    .map((entry) => JSON.stringify(toStable(entry)))
    .join('\n');
}

function readTable(entry: Readonly<Record<string, unknown>>): string {
  const [kind, body] = Object.entries(entry)[0] ?? [];

  if (!isRecord(body)) {
    throw new Error(`Cannot read the nftables entry ${JSON.stringify(entry)}`);
  }

  const table = kind === 'table' ? body['name'] : body['table'];

  return `${String(body['family'])} ${String(table)}`;
}

function toStable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => toStable(item));
  }

  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'handle')
      .map(([key, item]) => [key, toStableEntry(key, item)]),
  );
}

function toStableEntry(key: string, item: unknown): unknown {
  if (key === 'counter' && isRecord(item)) {
    const { packets: _packets, bytes: _bytes, ...counter } = item;

    return toStable(counter);
  }

  return UNORDERED_KEYS.has(key) && Array.isArray(item)
    ? item.map((element) => JSON.stringify(toStable(element))).toSorted()
    : toStable(item);
}

if (import.meta.main) {
  const json = await Bun.stdin.text();

  console.log(formatRuleset(json));
}
