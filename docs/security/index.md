# Security — authentication, the admin model & ownership

Identity for this pattern is **Cloudflare Access**: it hosts the login UI, brokers the identity
provider (Google / GitHub / email OTP — all free on Zero Trust, ≤50 users), and mints signed JWTs
for both humans (login) and machines (service tokens). Every Worker validates that JWT with **one
shared module** — `shared/access-jwt` (`verifyAccessJwt`) — against Access's public JWKS.

The domain has **two ownership models**. The whiskey catalogue is shared state: every
authenticated caller reads it (that is the discovery surface), and only **admins** write it —
authorisation, not just authentication. Reviews are per-user writes over shared reads: every
review row is owned by its author (`user_id` = the Access `sub` claim), every review write is
scoped `WHERE whiskey_id = ? AND user_id = ?`, and the one-review-per-user-per-whiskey rule is
a UNIQUE constraint, not a convention.

Auth is **config-gated like rate limiting and Turnstile**. With `ACCESS_AUD` unset the verifier
returns `disabled` and every request acts as the fixed **dev identity**
`{ sub: "dev", email: "dev@localhost" }` (`DEV_IDENTITY` in `shared/access-jwt`), so the
hermetic suite (`task ci`) and local `wrangler dev` need no tokens while still exercising the
ownership paths — and the local `ADMIN_EMAILS` default (`dev@localhost`) makes that identity an
admin, so the catalogue writes work too. Setting the two vars per Worker turns real enforcement
on: a missing or invalid token is then **always 401** on every endpoint — there is no
trusted-transport pass-through, because per-user data requires an identity, not transport
trust. First-party channels must forward the caller's JWT over their service binding (web and
agent both do).

## The admin model — `ADMIN_EMAILS`

The role model is one pure predicate: `isAdmin(email, ADMIN_EMAILS)` — a comma-separated,
case-insensitive allowlist of Access identity emails, checked by the `requireAdmin` middleware
on the catalogue writes (`POST/PATCH/DELETE /whiskeys*`). It runs after `requireAuth` (the
caller is known) and before the rate limiter (a 403 spends no budget). `GET /me` exposes the
decision so UIs can show or hide the curation controls — a hint, never the gate.

Deliberately a config allowlist rather than a **second Access application**: one enforcement
point in code, no extra hostname or Zero Trust app, and the list changes with a var update.
The trade-off is that changing admins is a config deploy, and the role lives outside the IdP —
if the real product later grows several roles or needs IdP-managed groups, swap the predicate's
input from `ADMIN_EMAILS` to an Access group claim; `requireAdmin` and every route stay put.
Neither var is a secret (emails gate nothing without a valid Access JWT for that email).

## Prerequisite — a custom domain (already owned: `domainapps.org`)

Access applications attach **per hostname in a zone you control**; `*.workers.dev` can't host one.
Add `domainapps.org` as a Cloudflare zone (free) and put each Worker on a subdomain, then create one
Access application per hostname. Zone, Access (≤50 users), and Worker custom domains are all free —
the only cost is owning the domain, which you already do.

| Worker | Hostname | Access application |
| --- | --- | --- |
| `whiskey-behaviour-service` | `whiskey-api.domainapps.org` | Self-hosted (+ a service token for direct/machine callers) |
| `whiskey-web` | `whiskey-web.domainapps.org` | Self-hosted (end-user login) |
| `whiskey-agent` | `whiskey-agent.domainapps.org` | Self-hosted, OIDC — the OAuth provider MCP clients authenticate against |
| `whiskey-data-products` | `whiskey-data.domainapps.org` | Self-hosted (gates the read surface) |

## The one seam — `shared/access-jwt`

`verifyAccessJwt(request, { teamDomain, aud }, key?)` returns `disabled` (auth off), `ok` (with the
caller's `{ email, sub }`), or `unauthorized` (with a `missing`/`invalid` reason). It reads the token
from the edge-injected `Cf-Access-Jwt-Assertion` header or an `Authorization: Bearer` token, and
verifies signature, `iss` (the team domain), `aud` (the app tag) and expiry. `key` is injectable so
the unit tests verify against a locally-signed key with no network. The module also exports
`DEV_IDENTITY` — the one fixed identity every enforcement point falls back to while auth is
disabled (policy lives at the enforcement points; the verifier stays pure). Issuer-agnostic by
construction: swapping Access for another OIDC provider (e.g. Supabase) later changes only
`teamDomain`/`aud` and the JWKS URL — every enforcement point below stays put.

## Where it's enforced

- **Domain API (`domain/api`).** `requireAuth` guards **every route** — the whole catalogue and
  review surface, `/me`, and the global `GET /events/stream` (only `/openapi.json` and `/docs`
  stay open). It runs before the rate limiter, so an unauthorised caller spends no budget, and
  it resolves the identity the review writes scope their SQL by (`identity.sub → user_id`, the
  seam the ownership test locks down). `requireAdmin` additionally guards the catalogue writes
  (the seam the admin test locks down). With Access enabled there is no unauthenticated path:
  service-binding callers with no token get 401 like anyone else — the web and agent channels
  forward the caller's JWT. The rate limiter buckets direct callers by `cf-connecting-ip` and
  service-binding callers by the authenticated `sub`. The contract documents the schemes:
  `securitySchemes` (`accessJwt`, `bearerAuth`) + a `401` on every operation and a `403` on
  every admin operation.
- **Web (`experiences/web`).** Behind an Access self-hosted app: Access renders the login page and
  injects the JWT (no login UI to build). The worker validates it on `/api/*` (defence in depth) and
  forwards `Cf-Access-Jwt-Assertion` to the domain on **every** proxied call — including the SSE
  stream and the admin catalogue writes (whose 403s the domain decides).
- **Mobile (`experiences/mobile`).** A native app can't ride the browser cookie, so `src/auth.ts`
  runs the Access **OIDC** flow (`expo-auth-session`, OAuth + PKCE, system browser) and attaches the
  token as a bearer — via an `openapi-fetch` middleware for HTTP, and via the fetch-streaming SSE
  reader (`src/sse.ts`) for the live feed (`EventSource` can't send headers). Gated on
  `EXPO_PUBLIC_ACCESS_*` — inert in the open demo.
- **Agent (`experiences/agent`).** `/mcp` and `/sse` are gated at the fetch boundary: with the
  hostname behind Access acting as the **OAuth provider**, MCP clients (Claude, MCP Inspector, the AI
  Playground) complete the browser auth flow and present the resulting JWT, which the worker
  validates — then captures into the session (`ctx.props`) and **forwards on every domain call**,
  so the reviews the tools write are the caller's own, and `add_whiskey` carries the caller's
  admin standing (or surfaces its absence as the API's 403).
- **Data products (`platform/data-products`).** A Hono middleware guards `/products/*` and
  `/run/summarise`; the visualisation page itself is gated at the edge by Access. The products
  themselves are content-free by construction (see [data products](../data-products/index.md)).

## One-time Zero Trust setup

1. Add `domainapps.org` as a zone; point each Worker at its subdomain (Workers → *worker* → Custom
   Domains, or a route).
2. Zero Trust → Access → Applications: create one application per hostname above, pick an identity
   provider, and set an access policy (the allow-list — this is why it's *gated* access, not open
   consumer signup). Each app has an **Audience (AUD) tag**.
3. For the domain's direct/machine callers, create a **service token** (Access → Service Auth) and add
   a policy that accepts it. Note the caveat: service-token JWTs carry an **empty `sub`**, so a
   machine caller has no per-user identity — see [productionising](../productionising/index.md).
4. Set the vars per Worker (none are secret): `ACCESS_TEAM_DOMAIN`
   (`https://<team>.cloudflareaccess.com`) and `ACCESS_AUD` (that app's tag) — and on the domain
   Worker, `ADMIN_EMAILS` (the real curators' emails, replacing the `dev@localhost` default).
   For mobile, set `EXPO_PUBLIC_ACCESS_TEAM_DOMAIN` and `EXPO_PUBLIC_ACCESS_CLIENT_ID`.

Validation needs only public material (JWKS + team domain + AUD tag), so **no secret lands in Worker
code**.

## Scope, honestly

- Access is **gated access** (allow-listed / invited identities via a policy), not self-serve
  consumer signup. Right for a reference; if the real product later needs public signups, swap the
  `verifyAccessJwt` seam to a consumer IdP — enforcement points, the forwarded-JWT flow, the
  `sub → user_id` mapping, the admin predicate, and the contract are unchanged.
- The custom-domain prerequisite is a setup step, not a recurring cost.
- This layer is **authentication + one role + row-level ownership**: catalogue writes need the
  allowlist, review writes are scoped to the caller's `sub`, and another user's review is simply
  not addressable for writing (ownership is the `(whiskey, caller)` pair — no review id crosses
  users). There is deliberately no richer role model — one admin tier, one user tier.
- Until the Access apps are provisioned every caller is the same dev identity (an admin), so the
  deployed demo behaves like one shared admin account. That is the config gate working as
  designed — set the vars to get real identities and a real allowlist.
