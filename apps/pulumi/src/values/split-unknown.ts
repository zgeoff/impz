import { hasUnknown } from './has-unknown';
import type { Props } from './parse-props';

export interface SplitProps {
  // the properties that hold no unknown value
  readonly known: Props;

  // the properties that hold an unknown value, at any depth
  readonly unknownKeys: ReadonlySet<string>;
}

export function splitUnknown(props: Readonly<Props>): SplitProps {
  const entries = Object.entries(props);

  return {
    known: Object.fromEntries(entries.filter(([, value]) => !hasUnknown(value))),
    unknownKeys: new Set(entries.filter(([, value]) => hasUnknown(value)).map(([key]) => key)),
  };
}
