import type { CoveredComponent, SignedMessage } from './types';

export type SignatureBase =
  | { readonly kind: 'base'; readonly base: string }
  | { readonly kind: 'missing'; readonly component: string };

// The text a signature covers (RFC 9421 section 2.5). A component that the message lacks makes
// the base impossible, and the answer names it. `request` is the message a response answers, for
// the components that carry `req`.
export function buildSignatureBase(
  message: Readonly<SignedMessage>,
  request: Readonly<SignedMessage> | null,
  components: readonly CoveredComponent[],
  paramsText: string,
): SignatureBase {
  const lines: string[] = [];

  for (const component of components) {
    const source = component.isReq ? request : message;
    const value = source === null ? null : findComponentValue(source, component.name);

    if (value === null) {
      return { kind: 'missing', component: `${component.name}${component.isReq ? ';req' : ''}` };
    }

    lines.push(`"${component.name}"${component.isReq ? ';req' : ''}: ${value}`);
  }

  lines.push(`"@signature-params": ${paramsText}`);

  return { kind: 'base', base: lines.join('\n') };
}

function findComponentValue(message: Readonly<SignedMessage>, name: string): string | null {
  if (name === '@method') {
    return message.method ?? null;
  }

  if (name === '@status') {
    return message.status === undefined ? null : String(message.status);
  }

  if (name.startsWith('@')) {
    return findUriComponent(message.targetUri, name);
  }

  return message.headers.get(name)?.trim() ?? null;
}

function findUriComponent(targetUri: string | undefined, name: string): string | null {
  if (targetUri === undefined) {
    return null;
  }

  const url = new URL(targetUri);

  if (name === '@target-uri') {
    return targetUri;
  }

  if (name === '@authority') {
    return url.host;
  }

  if (name === '@path') {
    return url.pathname;
  }

  return name === '@query' ? `?${url.search.slice(1)}` : null;
}
