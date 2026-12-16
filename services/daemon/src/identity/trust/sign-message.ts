import { buildSignatureBase } from './build-signature-base';
import { SIGNATURE_LABEL } from './constants';
import { formatSignatureParams } from './format-signature-params';
import type { CoveredComponent, SignatureParam, SignedMessage } from './types';

interface MessageToSign {
  readonly message: Readonly<SignedMessage>;

  // the request that a response answers
  readonly request: Readonly<SignedMessage> | null;
  readonly components: readonly CoveredComponent[];
  readonly params: readonly SignatureParam[];
  readonly sign: (bytes: Uint8Array) => Uint8Array;
}

export type SignedFields =
  | {
      readonly kind: 'signed';

      // the values of the Signature-Input and Signature fields
      readonly signatureInput: string;
      readonly signature: string;
    }
  | { readonly kind: 'missing'; readonly component: string };

export function signMessage(options: Readonly<MessageToSign>): SignedFields {
  const paramsText = formatSignatureParams(options.components, options.params);

  const built = buildSignatureBase(
    options.message,
    options.request,
    options.components,
    paramsText,
  );

  if (built.kind === 'missing') {
    return built;
  }

  const signature = options.sign(new TextEncoder().encode(built.base));

  return {
    kind: 'signed',
    signatureInput: `${SIGNATURE_LABEL}=${paramsText}`,
    signature: `${SIGNATURE_LABEL}=:${Buffer.from(signature).toString('base64')}:`,
  };
}
