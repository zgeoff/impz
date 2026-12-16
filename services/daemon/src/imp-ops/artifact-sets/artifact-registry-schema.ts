import * as z from 'zod';

// a registry host, its optional port, then lowercase path components
const REPOSITORY_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9.\-]*[a-z0-9])?|\[[0-9a-f:]+\])(?::\d+)?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+$/v;

export const ArtifactRegistrySchema = z
  .string()
  .regex(
    REPOSITORY_PATTERN,
    'must be an OCI repository, <host>[:<port>]/<path>, with no scheme, tag or digest',
  );
