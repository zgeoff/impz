import { pickServiceAddresses } from '@impz/api';
import { formatImpRef } from '@impz/client';
import type { Imp } from '@impz/client';
import { formatBytes, formatMib } from '@impz/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Button } from '../button/button';
import { CheckpointsPanel } from '../checkpoints/checkpoints-panel';
import { CpuPanel } from '../cpu/cpu-panel';
import { ErrorText } from '../error-text/error-text';
import { formatLabels } from '../imp-details/format-labels';
import { formatDiskUse, formatRelativeTime } from '../imp-details/format-relative-time';
import { useNow } from '../imp-details/use-now';
import { useImpd } from '../impd/impd';
import { LIVE, SLOW } from '../impd/live';
import { ForkDialog } from '../imps/fork-dialog';
import { ImpActions } from '../imps/imp-actions';
import { ImpNotes } from '../imps/imp-notes';
import { StateBadge } from '../imps/state-badge';
import styles from './page.module.css';

interface ImpPageProps {
  // the imp's ID, which no other imp shares
  readonly id: string;
}

export function ImpPage(props: ImpPageProps) {
  const impd = useImpd();
  const nowMs = useNow();
  const [forking, setForking] = useState(false);

  const imp = useQuery({
    ...impd.query.imps.get.queryOptions({ input: { name: props.id } }),
    ...LIVE,
  });

  if (imp.data === undefined) {
    return (
      <div className={styles['page']}>
        <Link to="/">All imps</Link>
        {imp.isPending && <p className={styles['empty']}>Loading…</p>}
        <ErrorText error={imp.error} />
      </div>
    );
  }

  return (
    <div className={styles['page']}>
      <header className={styles['header']}>
        <h1>{formatImpRef(imp.data)}</h1>
        <StateBadge state={imp.data.state} />
        {imp.data.allowedActions?.includes('copy') === true && (
          <div>
            <Button
              onClick={() => {
                setForking(true);
              }}
            >
              Fork
            </Button>
          </div>
        )}
      </header>
      <ImpActions imp={imp.data} afterDestroy="/" />
      <ImpNotes imp={imp.data} nowMs={nowMs} />
      <section className={styles['card']}>
        <ImpDetails imp={imp.data} nowMs={nowMs} />
      </section>
      <section className={styles['card']}>
        <CpuPanel imp={imp.data} />
      </section>
      <CheckpointsPanel imp={imp.data} nowMs={nowMs} />
      <ForkDialog open={forking} onOpenChange={setForking} source={imp.data} />
    </div>
  );
}

interface ImpDetailsProps {
  readonly imp: Imp;
  readonly nowMs: number;
}

function ImpDetails(props: ImpDetailsProps) {
  const impd = useImpd();
  const imp = props.imp;

  const urls = useQuery({
    ...impd.query.imps.url.queryOptions({ input: { name: imp.id } }),
    ...SLOW,
  });

  const addresses = urls.data?.addresses ?? [];
  const services = pickServiceAddresses(addresses);
  const https = addresses.find((each) => each.kind === 'https' && each.service === null);
  const tailnet = addresses.find((each) => each.kind === 'tailnet');

  return (
    <dl className={styles['details']}>
      {imp.project !== undefined && (
        <>
          <dt>Project</dt>
          <dd>{imp.project}</dd>
        </>
      )}
      {imp.labels !== undefined && (
        <>
          <dt>Labels</dt>
          <dd>{formatLabels(imp.labels)}</dd>
        </>
      )}
      <dt>Image</dt>
      <dd>{imp.image}</dd>
      <dt>Size</dt>
      <dd>
        {imp.vcpus} vCPU, {formatMib(imp.memoryMib)}
      </dd>
      <dt>RAM now</dt>
      <dd>
        {imp.ramMib === undefined ? 'not awake' : `${formatMib(imp.ramMib)} owned`}
        {imp.rssMib !== undefined && `, ${formatMib(imp.rssMib)} resident`}
      </dd>
      <dt>Disk</dt>
      <dd>
        {formatDiskUse(imp)}
        {imp.diskUsage !== undefined && `, ${formatBytes(imp.diskUsage.sharedBytes)} shared`}
      </dd>
      <dt>URL</dt>
      <dd>
        {https !== undefined && (
          <>
            <a href={https.url} target="_blank" rel="noreferrer">
              {https.url}
            </a>
            {' · '}
          </>
        )}
        <a href={imp.url} target="_blank" rel="noreferrer">
          {imp.url}
        </a>
        {tailnet !== undefined && (
          <>
            {' · '}
            <a href={tailnet.url} target="_blank" rel="noreferrer">
              {tailnet.url}
            </a>
          </>
        )}
        {urls.data?.missing !== undefined && (
          <div>impd could not read the URLs of {urls.data.missing.join(', ')}</div>
        )}
      </dd>
      {services.length > 0 && (
        <>
          <dt>Service URLs</dt>
          <dd>
            {services.map((address) => (
              <div key={address.service}>
                <a href={address.url} target="_blank" rel="noreferrer">
                  {address.url}
                </a>
              </div>
            ))}
          </dd>
        </>
      )}
      <dt>Address</dt>
      <dd>
        <code>{imp.ip}</code>, HTTP port {imp.httpPort}
      </dd>
      <dt>Created</dt>
      <dd>{formatRelativeTime(imp.createdAt, props.nowMs)}</dd>
      <dt>Last active</dt>
      <dd>{formatRelativeTime(imp.lastActiveAt, props.nowMs)}</dd>
      {imp.sleptAt !== undefined && (
        <>
          <dt>Asleep since</dt>
          <dd>{formatRelativeTime(imp.sleptAt, props.nowMs)}</dd>
        </>
      )}
    </dl>
  );
}
