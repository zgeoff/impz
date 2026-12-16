// The platform manifest that oci-fetch resolved, so an export reads the image whose config was
// read, whatever a tag points at by then.
export function buildPinnedOCIRef(ref: string, digest: string): string {
  return `${ref.split('@')[0] ?? ref}@${digest}`;
}
