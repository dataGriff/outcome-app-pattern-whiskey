# Productionising

This replication runs on Cloudflare's free plan and inherits the same demo boundaries as the
source pattern. Rather than duplicate the checklist, see the source repo's canonical guide:

- **[Productionising checklist](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/productionising/index.md)** —
  delivery semantics, contract evolution, observability, security, and scale-out.

Cloudflare-specific production levers noted elsewhere in these docs:

- **Cold tiering** the sealed archive to R2 Infrequent Access via a lifecycle rule — a paid
  lever, distinct from the free-plan *logical* tiering. See [data products](../data-products/index.md#cold-tiering-paid-lever).
- **Durable Object wall-clock** is the tightest free-tier budget. Note the global-stream model
  helps here relative to the todo port: SSE holders pin **one** object regardless of user
  count (connections still pin it, but not per-user multiplication) — the relay alarms are
  unchanged.
- **The admin allowlist** is a config var, which means admin changes are var updates. If roles
  multiply or need IdP management, move the predicate's input to an Access group claim — see
  [security](../security/index.md#the-admin-model--admin_emails).

## Known gap — machine callers once Access is enforced

The CI verify job smokes the deployed API as the **dev fallback identity**, which only exists
while `ACCESS_AUD` is unset. Once Access is enforced in production the smoke needs an **Access
service token** (`CF-Access-Client-Id`/`-Secret`) — and service-token JWTs carry an **empty
`sub`**, so a machine caller currently has no per-user identity to write reviews by (and an
empty email, so no admin standing either). The fix when it's needed: map service-token callers
to a synthetic machine user id at the `requireAuth` seam (and, if the smoke must curate,
allowlist a synthetic machine email). Documented here deliberately rather than built — the demo
doesn't enforce Access yet.
