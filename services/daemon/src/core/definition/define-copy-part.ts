import type { CopyPath } from './field-rules';

export type { CopyPath } from './field-rules';

type CopyRule = 'carry' | 'drop' | 'refuse' | 'silent';

type CopyChoice<Value> =
  | { readonly kind: 'carry'; readonly value: Value | null }
  | { readonly kind: Exclude<CopyRule, 'carry'>; readonly value: null };

export function defineCopyPart(name: string, rules: Readonly<Record<CopyPath, CopyRule>>) {
  return {
    name,
    rules,
    pick: <Value>(path: CopyPath, value: Value | null): CopyChoice<Value> => {
      const rule = rules[path];

      return rule === 'carry'
        ? { kind: rule, value }
        : { kind: value === null ? 'silent' : rule, value: null };
    },
  };
}
