import { isRecord } from './is-record';
import { parsePulumiValue } from './parse-pulumi-value';

export type Props = Record<string, unknown>;

export function parseProps(value: unknown): Props {
  const parsed = parsePulumiValue(value);

  return isRecord(parsed) ? parsed : {};
}
