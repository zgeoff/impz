import * as z from 'zod';
import { formatPlatform } from './pick-repo-digest';

const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/v);
const PlatformSchema = z.object({ os: z.string(), architecture: z.string() });
const ManifestEntrySchema = z.object({ digest: DigestSchema, platform: PlatformSchema.optional() });
const ManifestListSchema = z.object({ manifests: z.array(ManifestEntrySchema).optional() });

// An index names one manifest per platform. A manifest that is no index is its own platform's,
// and its digest is the one the registry gave the pull. Several variants of the platform give null:
// the pull's variant is not known, and a wrong pick keys one variant's rootfs by another's digest.
export function pickPlatformManifestDigest(
  manifestText: string,
  pulledDigest: string,
  platform: string,
): string | null {
  const parsed = ManifestListSchema.safeParse(JSON.parse(manifestText));

  if (!parsed.success) {
    return null;
  }

  if (parsed.data.manifests === undefined) {
    return pulledDigest;
  }

  const own = parsed.data.manifests.filter(
    (entry) => entry.platform !== undefined && isPlatform(entry.platform, platform),
  );

  return own.length === 1 ? (own[0]?.digest ?? null) : null;
}

function isPlatform(entry: z.infer<typeof PlatformSchema>, platform: string): boolean {
  return formatPlatform(entry.os, entry.architecture) === platform;
}
