import { formatQuotedString } from './format-quoted-string';
import type { CoveredComponent, SignatureParam } from './types';

// The value of a Signature-Input member and of the signature base's last line: the covered
// components as an inner list, then the parameters in the order given.
export function formatSignatureParams(
  components: readonly CoveredComponent[],
  params: readonly SignatureParam[],
): string {
  const covered = components
    .map((component) => `${formatQuotedString(component.name)}${component.isReq ? ';req' : ''}`)
    .join(' ');

  const tail = params
    .map(
      ([key, value]) =>
        `;${key}=${typeof value === 'number' ? String(value) : formatQuotedString(value)}`,
    )
    .join('');

  return `(${covered})${tail}`;
}
