// the two signed GET routes that serve a set to the peer it was sent to
export const SET_READ_PATHS = {
  index: '/move/set/index',
  blobPrefix: '/move/set/blob/',

  // `<hex>` is the sha256 digest of the blob, without its `sha256:` prefix
  blobHex: /^[0-9a-f]{64}$/u,
} as const;
