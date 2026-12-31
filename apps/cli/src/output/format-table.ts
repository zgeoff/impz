import type {
  AccessGrant,
  ApiCall,
  AuditEntry,
  BackupRun,
  BackupStatus,
  Checkpoint,
  Grant,
  Identity,
  Image,
  ImageBuildRun,
  Network,
  OAuthClient,
  OAuthEnrollment,
  OAuthGrant,
  OAuthPasskey,
  OrphanStorage,
  RefusedRequest,
  Service,
  Session,
  SessionLog,
  SshKey,
  StorageGc,
  SystemInfo,
  Token,
  TrustedHost,
} from '@impz/api';
import { formatGrantSpelling } from '@impz/api';
import { formatBytes, formatDuration, formatMib } from '@impz/shared';
import { getImageAliases } from '../image/get-image-aliases';

export type Row = readonly string[];

export function formatTable(header: Row, rows: readonly Row[]): string {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => (row[column] ?? '').length)),
  );

  return [header, ...rows]
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export function formatCheckpoints(checkpoints: readonly Checkpoint[]): string {
  return formatTable(
    ['ID', 'LABEL', 'CREATED', 'SIZE', 'DISK'],
    checkpoints.map((checkpoint) => [
      checkpoint.id,
      checkpoint.label ?? '',
      checkpoint.createdAt.toISOString(),
      checkpoint.sizeBytes === undefined
        ? ''
        : `${String(Math.round(checkpoint.sizeBytes / 1_048_576))} MiB`,
      formatMib(checkpoint.diskMib),
    ]),
  );
}

export function formatBackupStatus(status: Readonly<BackupStatus>): string {
  const table = formatTable(
    ['ID', 'TIME (UTC)', 'IMPS'],
    status.points.map((point) => [
      point.id.slice(0, 8),
      point.time.toISOString(),
      point.imps.join(' '),
    ]),
  );

  const check =
    status.lastCheck === null
      ? 'never'
      : `${status.lastCheck.at.toISOString()} ${status.lastCheck.error === undefined ? 'ok' : `FAILED: ${status.lastCheck.error}`}`;

  return [
    table,
    '',
    `last run:   ${status.lastRunAt?.toISOString() ?? 'never'}`,
    `last prune: ${status.lastPruneAt?.toISOString() ?? 'never'}`,
    `last check: ${check}`,
  ].join('\n');
}

export function formatHttps(info: SystemInfo['https']): string[][] {
  if (info === undefined) {
    return [];
  }

  if (info === null) {
    return [['https', 'off (IMP_DOMAIN unset)']];
  }

  return [
    ['https', `${info.apiHost}${formatDnsToken(info.dnsToken)}`],
    ['certificate', formatCertificate(info.certificate)],
    ...(info.records?.isOk === false
      ? [['dns records', `ERROR: ${info.records.error ?? 'the DNS records fail'}`]]
      : []),
    ...info.notListening.map((failure) => [
      'https',
      `ERROR: cannot listen on ${failure.address}: ${failure.error}`,
    ]),
  ];
}

type HttpsInfo = NonNullable<SystemInfo['https']>;

function formatDnsToken(token: HttpsInfo['dnsToken']): string {
  if (token === null) {
    return '';
  }

  return token.isOk
    ? ', DNS token file readable'
    : `, ERROR: ${token.error ?? 'the DNS token file fails'}`;
}

function formatCertificate(certificate: HttpsInfo['certificate']): string {
  const expiry =
    certificate.expiresAt === null ? 'none yet' : `expires ${certificate.expiresAt.toISOString()}`;

  const failure = certificate.lastError === null ? '' : `, ERROR: ${certificate.lastError}`;

  if (certificate.nextTryAt !== null) {
    return `${expiry}${failure}; impd tries again after ${certificate.nextTryAt.toISOString()}`;
  }

  return failure === ''
    ? expiry
    : `${expiry}${failure}; impd is trying again, or will within 10 minutes`;
}

export function formatArtifactFiles(files: SystemInfo['artifacts'], impdVersion: string): string {
  if (files === undefined) {
    return `unknown (impd ${impdVersion} predates it)`;
  }

  if (files.badCount === 0) {
    return 'none bad';
  }

  if (files.bad.length === 0) {
    return `${String(files.badCount)} bad`;
  }

  const listed = files.bad.map((artifact) => {
    const problems = artifact.parts.map((part) => `${part.part} ${part.problem}`).join(', ');

    return `${artifact.kind} ${artifact.name ?? artifact.id} (${problems})`;
  });

  const more = files.badCount - files.bad.length;

  return `${String(files.badCount)} bad: ${listed.join(', ')}${more > 0 ? `, and ${String(more)} more` : ''}`;
}

export function formatBootStatus(
  status: Readonly<SystemInfo['bootStatus']> | undefined,
  impdVersion: string,
): string {
  if (status === undefined) {
    return `unknown (impd ${impdVersion} predates it)`;
  }

  const notes: string[] = [];

  if (status.coldBoots > 0) {
    notes.push(`${String(status.coldBoots)} will boot cold`);
  }

  const { ipv6 = 0, ...parts } = status.outdated;

  const outdated = Object.entries(parts)
    .filter(([, count]) => count > 0)
    .map(([part, count]) => `${String(count)} ${part}`);

  if (outdated.length > 0) {
    notes.push(`outdated: ${outdated.join(', ')}`);
  }

  if (ipv6 > 0) {
    notes.push(`${String(ipv6)} with no IPv6 until a cold boot`);
  }

  return notes.length === 0 ? 'none' : notes.join('; ');
}

export function formatBackupRun(run: Readonly<BackupRun>): string {
  const lines = [
    `backup ${run.snapshotId.slice(0, 8)}: ${String(run.imps.length)} imps, ${String(Math.round(run.dataAddedBytes / 1_048_576))} MiB added in ${String(Math.round(run.durationMs / 1000))}s`,
    ...run.skipped.map((skip) => `left out ${skip.name}: ${skip.reason}`),
    ...(run.excluded ?? []).map((imp) => `not backed up ${imp.name}: ${imp.reason}`),
  ];

  return lines.join('\n');
}

export function formatSessions(sessions: readonly Readonly<Session>[]): string {
  return formatTable(
    ['NAME', 'STATE', 'ATTACHED', 'PID', 'SIZE', 'STARTED', 'COMMAND'],
    sessions.map((session) => [
      session.name,
      formatSessionState(session),
      session.attached ? 'yes' : 'no',
      String(session.pid),
      `${String(session.cols)}x${String(session.rows)}`,
      session.startedAt.toISOString(),
      session.argv.join(' '),
    ]),
  );
}

export function formatSessionLogs(logs: readonly SessionLog[]): string {
  return formatTable(
    ['SESSION', 'GENERATION', 'STATE', 'BYTES', 'OFFSETS', 'EXIT', 'STARTED'],
    logs.map((log) => [
      log.session,
      log.executionGeneration,
      formatLogState(log),
      String(log.bytes),
      `${String(log.logStart)}-${String(log.logEnd)}`,
      formatLogExit(log),
      log.startedAt.toISOString(),
    ]),
  );
}

export function formatServices(services: readonly Readonly<Service>[]): string {
  return formatTable(
    ['NAME', 'STATE', 'PID', 'RESTARTS', 'LAST EXIT', 'COMMAND'],
    services.map((service) => [
      service.name,
      service.state,
      service.pid === null ? '-' : String(service.pid),
      String(service.restarts),
      formatLastExit(service.lastExit),
      service.argv.join(' '),
    ]),
  );
}

export function formatImages(images: readonly Image[]): string {
  return formatTable(
    ['NAME', 'ALIASES', 'REF', 'DIGEST', 'SIZE', 'PINNED'],
    images.map((image) => [
      image.name,
      getImageAliases(image).join(',') || '-',
      image.ref,
      image.digest.slice(0, 19),
      `${String(Math.round(image.sizeBytes / 1_048_576))} MiB`,
      image.pinned ? 'yes' : '-',
    ]),
  );
}

export function formatImageBuilds(builds: readonly ImageBuildRun[], nowMs: number): string {
  return formatTable(
    ['NAME', 'SOURCE', 'STARTED', 'ELAPSED', 'PHASE', 'UNTIL', 'STEP', 'BUILDER'],
    builds.map((build) => [
      build.name,
      build.source,
      build.startedAt.toISOString().replace(/\.\d+Z$/v, 'Z'),
      formatDuration(Math.max(0, nowMs - build.startedAt.getTime())),
      build.phase,
      build.expiresAt?.toISOString().replace(/\.\d+Z$/v, 'Z') ?? '-',
      build.step ?? '-',
      build.builder ?? '-',
    ]),
  );
}

export function formatNetworks(networks: readonly Network[]): string {
  return formatTable(
    ['NAME', 'IMPS'],
    networks.map((network) => [
      network.name,
      network.imps.length === 0 ? '-' : network.imps.join(','),
    ]),
  );
}

// an impd from before grantable lists or image ref prefixes leaves the fields
// out, and the client applies no schema default
type WithOptionalGrantable<T> = Omit<T, 'grantable' | 'imageRefPrefix'> & {
  readonly grantable?: readonly string[] | undefined;
  readonly imageRefPrefix?: string | null | undefined;
};

export function formatTokens(tokens: readonly WithOptionalGrantable<Token>[]): string {
  return formatTable(
    ['NAME', 'SCOPE', 'IMPS', 'GRANTS', 'GRANTABLE', 'IMAGE REF PREFIX', 'SSH KEYS', 'CREATED'],
    tokens.map((token) => [
      token.name,
      token.grants === undefined ? token.scope : '-',
      token.grants === undefined ? formatImpPatterns(token.imps) : '-',
      formatGrantList(token.grants, '-'),
      formatGrantable(token, '-'),
      token.imageRefPrefix ?? '-',
      String(token.sshKeys.length),
      token.createdAt.toISOString(),
    ]),
  );
}

export function formatTrustedHosts(hosts: readonly TrustedHost[]): string {
  return formatTable(
    ['NAME', 'ISSUER', 'THUMBPRINT', 'URL', 'GRANTS', 'TRUSTED'],
    hosts.map((host) => [
      host.name,
      host.issuer,
      host.thumbprints.join(','),
      host.url ?? '-',
      host.isGrantsKept ? 'kept' : 'none',
      host.createdAt.toISOString(),
    ]),
  );
}

export function formatOAuthClients(clients: readonly OAuthClient[]): string {
  return formatTable(
    ['NAME', 'CLIENT ID', 'REDIRECT URIS', 'CREATED'],
    clients.map((client) => [
      client.name,
      client.clientId,
      client.redirectUris.join(','),
      client.createdAt.toISOString(),
    ]),
  );
}

export function formatOAuthGrants(grants: readonly OAuthGrant[]): string {
  return formatTable(
    ['ID', 'CLIENT', 'APPROVED BY', 'SCOPE', 'CREATED', 'LAST USED'],
    grants.map((grant) => [
      grant.id,
      grant.client,
      grant.approvedBy,
      grant.scope,
      grant.createdAt.toISOString(),
      grant.lastUsedAt?.toISOString() ?? '-',
    ]),
  );
}

export function formatOAuthPasskeys(passkeys: readonly OAuthPasskey[]): string {
  return formatTable(
    ['ID', 'CREATED', 'LAST USED'],
    passkeys.map((passkey) => [
      passkey.id,
      passkey.createdAt.toISOString(),
      passkey.lastUsedAt?.toISOString() ?? '-',
    ]),
  );
}

export function formatOAuthEnrollment(enrollment: Readonly<OAuthEnrollment>): string {
  const page =
    enrollment.url ?? 'the enroll page of the public MCP route, once IMP_MCP_PUBLIC_URL is set';

  return [
    `token: ${enrollment.token}`,
    `open ${page}, enter the token, and enroll a passkey; the token works once`,
  ].join('\n');
}

export function formatSshKey(key: SshKey): string {
  return key.comment === '' ? key.fingerprint : `${key.fingerprint} ${key.comment}`;
}

export function formatIdentity(identity: WithOptionalGrantable<Identity>): string {
  const names = formatGrantable(identity, '');
  const grants = names === '' ? '' : `; may grant ${names}`;
  const prefix = identity.imageRefPrefix ?? null;
  const images = prefix === null ? '' : `; may add images from ${prefix}`;
  const held = formatGrantList(identity.grants, '');

  // the grants decide what a caller may do; the scope and imps of an impd from before grants do
  const reach =
    held === ''
      ? `${identity.scope} on ${identity.imps === null ? 'every imp' : identity.imps.join(',')}`
      : `grants ${held}`;

  return `${identity.kind} ${identity.name}: ${reach}${grants}${images}`;
}

export function formatAudit(entries: readonly AuditEntry[]): string {
  return formatTable(
    ['TIME', 'IMP', 'SECRET', 'METHOD', 'HOST', 'PATH', 'STATUS', 'BYTES', 'MS'],
    entries.map((entry) => [
      entry.at.toISOString(),
      entry.imp,
      entry.secret,
      entry.method,
      entry.host,
      entry.path,
      String(entry.status),
      `${String(entry.requestBytes)}/${String(entry.responseBytes)}`,
      String(entry.durationMs),
    ]),
  );
}

export function formatRefusedRequests(refused: readonly RefusedRequest[]): string {
  return formatTable(
    ['TIME', 'IMP', 'METHOD', 'HOST', 'PATH', 'STATUS', 'MS', 'REASON', 'DETAIL'],
    refused.map((entry) => [
      entry.at.toISOString(),
      entry.imp,
      entry.method ?? '-',
      entry.host ?? '-',
      entry.path ?? '-',
      String(entry.status),
      String(entry.durationMs),
      entry.reason,
      entry.detail ?? '-',
    ]),
  );
}

// an impd from before grant scopes sends no scope
type ShownGrant = Omit<Grant, 'scope'> & { readonly scope?: Grant['scope'] | undefined };

export function formatGrants(grants: readonly Readonly<ShownGrant>[]): string {
  return formatTable(
    ['SECRET', 'METHODS', 'PATHS', 'REPOS'],
    grants.map((grant) => [
      grant.secret,
      grant.filter?.methods?.join(',') ?? '*',
      grant.filter?.paths?.join(',') ?? '*',
      formatScope(grant.scope),
    ]),
  );
}

export function formatApiCalls(calls: readonly ApiCall[]): string {
  return formatTable(
    ['TIME', 'IMP', 'PROCEDURE', 'ACTOR', 'OUTCOME', 'MS', 'DETAIL'],
    calls.map((call) => [
      call.at.toISOString(),
      call.imp ?? '-',
      call.procedure,
      call.actorName === undefined ? call.actor : `${call.actor} ${call.actorName}`,
      call.outcome,
      String(call.durationMs),
      call.detail ?? '-',
    ]),
  );
}

export function formatGc(gc: Readonly<StorageGc>): string {
  const kept = gc.kept ?? [];

  const removed =
    gc.dropped.length === 0
      ? 'nothing to remove'
      : formatTable(
          ['KIND', 'ID'],
          gc.dropped.map((dropped) => [dropped.kind, dropped.id]),
        );

  const lines = [
    gc.dryRun && gc.dropped.length > 0 ? `${removed}\n(dry run: nothing removed)` : removed,
  ];

  if (kept.length > 0) {
    lines.push(
      `\nkept ${String(kept.length)} orphans the database does not name; \`impz system gc --orphans\` retires them:`,
      formatTable(
        ['KIND', 'ID', 'LOCATION', 'SIZE', 'CREATED', 'SNAPSHOTS'],
        kept.map((orphan) => [
          orphan.kind,
          orphan.id,
          orphan.location,
          formatBytes(orphan.bytes),
          orphan.createdAt?.toISOString() ?? '-',
          formatOrphanContents(orphan),
        ]),
      ),
    );
  }

  return lines.join('\n');
}

function formatLogState(log: SessionLog): string {
  if (log.stopped !== undefined) {
    return `${log.state} (stopped: ${log.stopped})`;
  }

  return log.complete ? `${log.state} (complete)` : log.state;
}

function formatLogExit(log: SessionLog): string {
  if (log.exitCode === undefined) {
    return '-';
  }

  return log.exitCode === null ? 'signal' : String(log.exitCode);
}

function formatSessionState(session: Readonly<Session>): string {
  if (session.exit === undefined) {
    return session.state;
  }

  const how = session.exit.signal ?? `code ${String(session.exit.code)}`;

  return `exited (${how})`;
}

function formatLastExit(exit: Service['lastExit']): string {
  if (exit === null) {
    return '-';
  }

  return exit.signal ?? `code ${String(exit.code)}`;
}

function formatGrantable(
  entry: Readonly<{ grantable?: readonly string[] | undefined }>,
  none: string,
): string {
  const names = entry.grantable ?? [];

  return names.length === 0 ? none : names.join(',');
}

function formatOrphanContents(orphan: Readonly<OrphanStorage>): string {
  if (orphan.files !== undefined) {
    return `${String(orphan.files.length)} files`;
  }

  return orphan.snapshots.length === 0 ? '-' : orphan.snapshots.join(',');
}

// an impd from before grants sends none, and a token made before them holds none of its own
function formatImpPatterns(imps: readonly string[] | null): string {
  return imps === null ? '*' : imps.join(',');
}

function formatGrantList(
  grants: readonly Readonly<AccessGrant>[] | undefined,
  none: string,
): string {
  return grants === undefined || grants.length === 0
    ? none
    : grants.map((grant) => formatGrantSpelling(grant)).join(' ');
}

// a dash for a secret that takes no scope, and for a grant whose impd sent none; otherwise the
// scope as `impz grants add --repos` takes it
function formatScope(scope: ShownGrant['scope']): string {
  if (scope === null || scope === undefined) {
    return '-';
  }

  return scope.repositories === 'all'
    ? `${scope.owner}:all`
    : scope.repositories.map((name) => `${scope.owner}/${name}`).join(',');
}
