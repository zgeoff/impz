import { formatImpRef } from '@impz/client';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { ConsoleView } from '../console/console-view';
import { createConsoleSource } from '../console/create-console-source';
import { ErrorText } from '../error-text/error-text';
import { useImpd } from '../impd/impd';
import { LIVE } from '../impd/live';
import styles from './page.module.css';

interface ConsolePageProps {
  // the imp's ID, which no other imp shares
  readonly id: string;
}

export function ConsolePage(props: ConsolePageProps) {
  const impd = useImpd();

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

  return <ConsoleSession id={props.id} reference={formatImpRef(imp.data)} />;
}

interface ConsoleSessionProps {
  readonly id: string;
  readonly reference: string;
}

function ConsoleSession(props: ConsoleSessionProps) {
  const impd = useImpd();

  // the imp's ID, not its reference, so a move to another project keeps the open console
  const source = useMemo(() => createConsoleSource(impd.client, props.id), [impd, props.id]);

  return (
    <div className={`${styles['page'] ?? ''} ${styles['full'] ?? ''}`}>
      <header className={styles['header']}>
        <h1>{props.reference}</h1>
        <Link to="/imps/$id" params={{ id: props.id }}>
          Details
        </Link>
      </header>
      <ConsoleView source={source} label={props.reference} />
    </div>
  );
}
