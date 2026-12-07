import { useQuery } from '@tanstack/react-query';
import { ErrorText } from '../error-text/error-text';
import { formatRelativeTime } from '../imp-details/format-relative-time';
import { useNow } from '../imp-details/use-now';
import { useImpd } from '../impd/impd';
import { SLOW } from '../impd/live';
import tableStyles from '../table/table.module.css';
import styles from './page.module.css';

export function CallsPage() {
  const impd = useImpd();
  const nowMs = useNow();
  const calls = useQuery({ ...impd.query.audit.calls.queryOptions({ input: {} }), ...SLOW });

  return (
    <div className={styles['page']}>
      <header className={styles['header']}>
        <h1>API calls</h1>
      </header>
      <ErrorText error={calls.error} />
      {calls.data !== undefined && (
        <table className={tableStyles['table']}>
          <thead>
            <tr>
              <th>When</th>
              <th>Imp</th>
              <th>Procedure</th>
              <th>Actor</th>
              <th>Outcome</th>
              <th className={tableStyles['numeric']}>Ms</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {calls.data.map((call) => (
              <tr
                key={`${call.at.toISOString()} ${call.procedure} ${call.actor} ${call.actorName ?? ''}`}
              >
                <td>{formatRelativeTime(call.at, nowMs)}</td>
                <td>{call.imp ?? '-'}</td>
                <td>{call.procedure}</td>
                <td>
                  {call.actorName === undefined ? call.actor : `${call.actor} ${call.actorName}`}
                </td>
                <td>{call.outcome}</td>
                <td className={tableStyles['numeric']}>{call.durationMs}</td>
                <td>{call.detail ?? '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
