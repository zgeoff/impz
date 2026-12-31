import type { BrokerRule } from '@impz/api';

export function renderCredential(rule: Readonly<BrokerRule>, value: string): string {
  if (rule.scheme === 'bearer') {
    return `Bearer ${value}`;
  }

  if (rule.scheme === 'basic') {
    return `Basic ${Buffer.from(`${rule.user ?? ''}:${value}`).toString('base64')}`;
  }

  return value;
}
