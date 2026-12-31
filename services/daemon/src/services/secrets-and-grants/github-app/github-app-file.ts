import * as z from 'zod';
import { parseOAuthState } from '../oauth/parse-oauth-state';
import type { OAuthStateFile } from '../oauth/parse-oauth-state';

// A github-app secret's value file holds the App's private key and the outcome of the last mint,
// and never an installation token: impd keeps those in memory.
const FileSchema = z.object({
  // oxlint-disable-next-line id-length -- `v` is the state file's version field
  v: z.literal(1),
  privateKey: z.string().min(1).max(16_384),
  status: z.enum(['pending', 'ready', 'failed']),
  lastMintAt: z.number().nullable(),
  error: z.string().max(200).nullable(),
});

export type GithubAppFile = z.infer<typeof FileSchema>;

export function buildPendingGithubAppFile(privateKey: string): GithubAppFile {
  // oxlint-disable-next-line id-length -- `v` is the state file's version field
  return { v: 1, privateKey, status: 'pending', lastMintAt: null, error: null };
}

export function parseGithubAppFile(text: string): GithubAppFile | null {
  try {
    const parsed = FileSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function formatGithubAppFile(file: Readonly<GithubAppFile>): string {
  return JSON.stringify(file);
}

// A file from an impd that kept the installation token beside the key. Returns the file it becomes,
// without the token, or null when the text is no such file.
export function parseLegacyGithubAppFile(text: string): GithubAppFile | null {
  const legacy = parseOAuthState(text);

  if (legacy === null) {
    return null;
  }

  return {
    // oxlint-disable-next-line id-length -- `v` is the state file's version field
    v: 1,
    privateKey: legacy.refreshToken,
    status: pickLegacyStatus(legacy),
    lastMintAt: legacy.refreshedAt,
    error: legacy.error,
  };
}

// a refresh that failed after a good one left the state ready with an error, which a mint now
// reports as failed
function pickLegacyStatus(legacy: Readonly<OAuthStateFile>): GithubAppFile['status'] {
  if (legacy.status !== 'ready') {
    return 'pending';
  }

  return legacy.error === null ? 'ready' : 'failed';
}
