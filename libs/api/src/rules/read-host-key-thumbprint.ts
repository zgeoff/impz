import { calculateJwkThumbprint } from 'jose';
import type { HostKey } from '../schemas/host-key-schema';

// The RFC 7638 thumbprint of the key: the SHA-256 of its required members, as base64url. It covers
// the key and not the `kid`, so two documents with one key share it.
export function readHostKeyThumbprint(key: Readonly<HostKey>): Promise<string> {
  return calculateJwkThumbprint({ ...key }, 'sha256');
}
