import { isRecord } from '@zgeoff/std';
import * as z from 'zod';

const RowSchema = z.record(z.string(), z.unknown());
const RulesetSchema = z.object({ nftables: z.array(RowSchema) });

// what nft numbers or counts anew on each host, which no rule depends on
const VOLATILE_KEYS = new Set(['handle', 'packets', 'bytes']);

// Prints the output of `nft --json list ruleset` with one table, set, chain or rule on each line, so
// two hosts with the same rules print the same text. Rules keep their order, which decides what they
// do. The elements of a set have none, so they are sorted.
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

  const kept = Object.entries(value).filter(([key]) => !VOLATILE_KEYS.has(key));

  return Object.fromEntries(
    kept.map(([key, item]) => [key, key === 'elem' ? toSortedElements(item) : toStable(item)]),
  );
}

function toSortedElements(elements: unknown): unknown {
  return Array.isArray(elements)
    ? elements.map((element) => JSON.stringify(toStable(element))).toSorted()
    : toStable(elements);
}

if (import.meta.main) {
  const json = await Bun.stdin.text();

  console.log(formatRuleset(json));
}
