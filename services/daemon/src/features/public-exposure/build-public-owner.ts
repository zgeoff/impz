// Cloudflare keeps 100 characters of a comment
const MAX_OWNER_LENGTH = 100;

// The mark on each DNS record this feature makes, by which it knows them again.
export function buildPublicOwner(domain: string): string {
  const owner = `impd public imps of ${domain}`;

  if (owner.length <= MAX_OWNER_LENGTH) {
    return owner;
  }

  const hash = new Bun.CryptoHasher('sha256').update(domain).digest('hex');

  return `impd public imps of sha256:${hash.slice(0, 32)}`;
}
