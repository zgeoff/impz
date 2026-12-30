# Access

Access resolves the caller and decides what that caller can do. The
[Access design](../../../../../docs/design/services/access.md) defines credential precedence, grant
matching, and revocation.

Access opens the token, bound SSH key, and call audit tables during table assembly. The daemon loads
the token store before it assembles the runtime procedures. The [public declaration](./public.ts)
gives `tokens.*` and `audit.calls` to the procedure registry. Token management checks host-wide
`manage` at entry. Each token write passes the caller's host check into its transaction. When a
token update drops grants, Access asks the broker to apply the change after commit.

`tokens.whoami` returns the checked caller's identity. `audit.calls` uses the caller's live read
rights and filters the result by imp. A named live imp is read by ID so the result cannot include
rows from an earlier imp with the same name. The stored placement governs visibility for rows whose
imp has been removed.
