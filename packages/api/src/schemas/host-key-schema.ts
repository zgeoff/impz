import * as z from 'zod';

// Unpadded base64url of 32 bytes: 43 characters, whose last one holds 4 bits of data and two
// zero bits. A padded or otherwise different spelling of the same bytes is no key document, as it
// would give another thumbprint.
const HostKeyXSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u, 'must be the unpadded base64url of 32 bytes');

// What a host's public key is as a document: an Ed25519 JWK whose `kid` is its issuer. Any other
// member, such as the private `d`, fails the parse.
export const HostKeySchema = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: HostKeyXSchema,
  alg: z.literal('EdDSA'),
  use: z.literal('sig'),
  kid: z.string().regex(/^host:[0-9a-f]{32}$/u, 'must be host: and the host ID, 32 hex digits'),
});

export type HostKey = z.infer<typeof HostKeySchema>;

export const TrustedHostNameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,62}$/u,
    'must be 1 to 63 lowercase letters, digits, ".", "_" or "-"',
  );

// Where a move to a host goes: an http or https origin with no credentials, path, query or
// fragment, kept as its origin. Whether the address is on the tailnet is for impd to check.
export const HostUrlSchema = z
  .url({ protocol: /^https?$/u })
  .refine((text) => isBareOrigin(new URL(text)), {
    message: 'must be an http or https origin with no credentials, path, query or fragment',
  })
  .transform((text) => new URL(text).origin);

function isBareOrigin(url: URL): boolean {
  return (
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === ''
  );
}

export const ThumbprintSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

export const HostKeyInfoSchema = z.object({
  issuer: HostKeySchema.shape.kid,
  key: HostKeySchema,

  // RFC 7638, SHA-256, base64url
  thumbprint: ThumbprintSchema,
});

export const TrustedHostSchema = z.object({
  name: TrustedHostNameSchema,
  issuer: HostKeySchema.shape.kid,
  kind: z.literal('host'),
  keys: z.array(HostKeySchema).readonly(),
  thumbprints: z.array(ThumbprintSchema).readonly(),

  // where a move to this host goes; null for a host trusted with none, and for an older impd
  url: z.string().nullable().default(null),

  // whether an imp that this host moves here over a set keeps its grants; false for an older impd
  isGrantsKept: z.boolean().default(false),
  createdAt: z.date(),
});

export type TrustedHost = z.infer<typeof TrustedHostSchema>;
