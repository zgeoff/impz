import { hasUnknown, parseProps } from '../values';

// A provider that now talks to another impd owns none of the IDs that its resources hold, so a
// change of url replaces every resource made through it. A change of token changes the provider
// only.
export function diffConfig(
  olds: unknown,
  news: unknown,
): { readonly changes: boolean; readonly replaces: string[] } {
  const oldProps = parseProps(olds);
  const newProps = parseProps(news);
  const isUrlChanged = hasUnknown(newProps['url']) || newProps['url'] !== oldProps['url'];

  return {
    changes: isUrlChanged || newProps['token'] !== oldProps['token'],
    replaces: isUrlChanged ? ['url'] : [],
  };
}
