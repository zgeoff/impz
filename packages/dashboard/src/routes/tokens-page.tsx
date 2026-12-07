import { ScopeSchema, formatGrantSpelling } from '@impz/api';
import type { SshKey, Token } from '@impz/client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../button/button';
import { ErrorText } from '../error-text/error-text';
import formStyles from '../forms/form.module.css';
import { formatRelativeTime } from '../imp-details/format-relative-time';
import { useNow } from '../imp-details/use-now';
import { useImpd } from '../impd/impd';
import { SLOW } from '../impd/live';
import { useRefresh } from '../impd/use-refresh';
import { ConfirmDialog } from '../modal/confirm-dialog';
import tableStyles from '../table/table.module.css';
import styles from './page.module.css';
import { listTokenGrants, readTokenInput } from './read-token-input';

// impd keeps only a hash of a new token's secret, so the page can show the
// secret only until it is left
interface MadeToken {
  readonly name: string;
  readonly secret: string;
}

export function TokensPage() {
  const impd = useImpd();
  const nowMs = useNow();
  const refresh = useRefresh();
  const [made, setMade] = useState<MadeToken | null>(null);
  const [removing, setRemoving] = useState<Token | null>(null);
  const [addedRows, setAddedRows] = useState<readonly number[]>([]);
  const [nextRow, setNextRow] = useState(0);
  const tokens = useQuery({ ...impd.query.tokens.list.queryOptions(), ...SLOW });

  const create = useMutation({
    mutationFn: (form: FormData) => impd.client.tokens.create(readTokenInput(form)),
    onSuccess: (result) => {
      setMade({ name: result.token.name, secret: result.secret });
    },
    onSettled: refresh,
  });

  return (
    <div className={styles['page']}>
      <header className={styles['header']}>
        <h1>Tokens</h1>
      </header>
      <form
        className={`${styles['card'] ?? ''} ${formStyles['form'] ?? ''}`}
        onSubmit={(event) => {
          event.preventDefault();

          const form = event.currentTarget;

          create.mutate(new FormData(form), {
            onSuccess: () => {
              form.reset();

              setAddedRows([]);
            },
          });
        }}
      >
        <div className={formStyles['row']}>
          <label className={formStyles['field']}>
            Name
            <input name="name" required placeholder="ci" autoComplete="off" />
          </label>
          <label className={formStyles['field']}>
            Scope
            <select name="scope" defaultValue="read">
              <option value="">none, only the grants below</option>
              {ScopeSchema.options.map((scope) => (
                <option key={scope} value={scope}>
                  {scope}
                </option>
              ))}
            </select>
          </label>
          <label className={formStyles['field']}>
            Imps
            <input name="imps" placeholder="every imp, or dev-*, ci-*" autoComplete="off" />
          </label>
        </div>
        {addedRows.map((row) => (
          <div key={row} className={formStyles['row']}>
            <label className={formStyles['field']}>
              Grant scope
              <select name="grant-scope" defaultValue="read">
                {ScopeSchema.options.map((scope) => (
                  <option key={scope} value={scope}>
                    {scope}
                  </option>
                ))}
              </select>
            </label>
            <label className={formStyles['field']}>
              Grant selector
              <input
                name="grant-selector"
                required
                placeholder="all, or project=shop,label=tier=web"
                autoComplete="off"
              />
            </label>
            <Button
              onClick={() => {
                setAddedRows(addedRows.filter((each) => each !== row));
              }}
            >
              Remove grant
            </Button>
          </div>
        ))}
        <ErrorText error={create.error} />
        <div className={formStyles['actions']}>
          <Button
            onClick={() => {
              setAddedRows([...addedRows, nextRow]);
              setNextRow(nextRow + 1);
            }}
          >
            Add grant
          </Button>
          <Button tone="primary" type="submit" disabled={create.isPending}>
            Make token
          </Button>
        </div>
      </form>
      {made !== null && <MadeTokenCard made={made} />}
      <ErrorText error={tokens.error} />
      {tokens.data !== undefined && (
        <table className={tableStyles['table']}>
          <thead>
            <tr>
              <th>Token</th>
              <th>Scope</th>
              <th>Imps</th>
              <th>Grants</th>
              <th>SSH keys</th>
              <th>Made</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {tokens.data.map((token) => (
              <tr key={token.name}>
                <td>{token.name}</td>
                <td>{token.grants === undefined ? token.scope : '-'}</td>
                <td>{formatImps(token)}</td>
                <td>
                  {listTokenGrants(token)
                    .map((grant) => formatGrantSpelling(grant))
                    .join(' ')}
                </td>
                <td>{formatSshKeys(token.sshKeys)}</td>
                <td>{formatRelativeTime(token.createdAt, nowMs)}</td>
                <td className={tableStyles['actions']}>
                  <Button
                    tone="danger"
                    onClick={() => {
                      setRemoving(token);
                    }}
                  >
                    Delete
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {removing !== null && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setRemoving(null);
            }
          }}
          title={`Delete ${removing.name}?`}
          description="Its sessions, streams and sockets end at once."
          confirmLabel="Delete"
          onConfirm={async () => {
            await impd.client.tokens.delete({ name: removing.name });

            await refresh();
          }}
        />
      )}
    </div>
  );
}

interface MadeTokenCardProps {
  readonly made: MadeToken;
}

function MadeTokenCard(props: MadeTokenCardProps) {
  const copy = useMutation({
    mutationFn: () => navigator.clipboard.writeText(props.made.secret),
  });

  return (
    <section className={styles['card']} aria-label={`Secret of ${props.made.name}`}>
      <p>
        The secret of <strong>{props.made.name}</strong>. impd shows it only this once.
      </p>
      <code>{props.made.secret}</code>
      <ErrorText error={copy.error} />
      <div className={formStyles['actions']}>
        <Button
          onClick={() => {
            copy.mutate();
          }}
        >
          {copy.isSuccess ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </section>
  );
}

// the grants of a token made with them decide its access, so its imps summary stays blank
function formatImps(token: Readonly<Pick<Token, 'grants' | 'imps'>>): string {
  if (token.grants !== undefined) {
    return '-';
  }

  return token.imps === null ? 'every imp' : token.imps.join(', ');
}

function formatSshKeys(keys: readonly SshKey[]): string {
  if (keys.length === 0) {
    return 'none';
  }

  return keys
    .map((key) => (key.comment === '' ? key.fingerprint : `${key.comment} ${key.fingerprint}`))
    .join(', ');
}
