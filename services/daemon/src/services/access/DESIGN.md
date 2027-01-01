# Access

Access resolves the caller and decides what that caller can do. The
[Access design](../../../../../docs/design/services/access.md) defines credential precedence, grant
matching, and revocation.

## Tokens and audit calls

Access opens the token, bound SSH key, and call audit tables during table assembly. The daemon loads
the token store before it assembles the runtime procedures. The [public declaration](./public.ts)
gives `tokens.*` and `audit.calls` to the procedure registry. Token management checks host-wide
`manage` at entry. Each token write passes the caller's host check into its transaction. When a
token update drops grants, Access asks the broker to apply the change after commit.

`tokens.list` and `audit.calls` refresh the caller before reading data. The credential row can
disappear after admission and before the in-memory revocation arrives. `audit.calls` filters imps
using the refreshed caller's rights. A named live imp is read by ID so the result cannot include
rows from an earlier imp with the same name. The stored placement governs visibility for rows whose
imp has been removed. `tokens.whoami` returns the checked caller's identity.

## Checking a call

[`Access`](./types.ts) sequences the call. The API surface hands it the procedure's metadata, the
input and the handler. Access runs the handler when it allows the call, and records the outcome. The
composition root builds the object with its target readers, and the surface maps its errors to the
API's.

Access resolves a named target once for the initial and refreshed credential checks. A caller sees
the same refusal for a hidden or out-of-scope imp as for a missing one. Access binds a write check
to the resolved imp ID and evaluates the live credential and current imp inside the transaction. For
a legacy route it binds the same decision to the [write target](./build-write-target.ts), and the
service that writes runs it after its wait.

Access also owns the host-wide manage requirement for creating an imp on a private network and the
source-imp permission for creating from a template. The create route checks both again inside the
write transaction.

A claimed imp refuses a call whose procedure says so, in the words of the claim. An imp that a claim
hides is missing to every caller, with one exception: when a move hides it, a caller who may use or
change it gets `MOVED` or `ARRIVING`.
