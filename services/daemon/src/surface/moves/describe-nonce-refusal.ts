import { match } from 'ts-pattern';

export function describeNonceRefusal(outcome: 'stale' | 'ahead' | 'replayed' | 'full'): string {
  return match(outcome)
    .with('stale', () => 'the request is too old')
    .with('ahead', () => 'the request is dated ahead of this host')
    .with('replayed', () => 'this request was sent before')
    .with('full', () => 'too many requests from this host')
    .exhaustive();
}
