# Testing

Two layers: a hermetic suite that runs pre-deploy, and the real `datacontract test` that runs
post-deploy against R2. Together they are the drift gates — keep them green.

## Hermetic suite (`task ci`)

Runs with no cloud dependencies, the one command agents, developers, and CI all invoke. Access
is unprovisioned in the suite, so every request acts as the fixed dev identity — which the
local `ADMIN_EMAILS` default marks as an admin, so the catalogue-write paths run exactly as
they do in production, just with one known user. The non-admin paths are exercised by
overriding the allowlist per request (below).

- **Contract lints** — the OpenAPI, AsyncAPI, and data contracts.
- **Generated-types staleness** — the typed client is regenerated and must match what's
  committed.
- **Typecheck** — across the four Workers + the mobile app.
- **Unit / integration / data-product / agent tests** — full catalogue + review behaviour
  (including the review upsert: 201 create, 200 replace, aggregates that follow), the event
  contract per mutation type across all six events (including the origin dimensions: declared
  `X-Channel`/`X-Test` flow into the event, unrecognised channels record as `api`), the queue
  consumer landing partitioned JSONL **with the whiskey name and review notes stripped** and
  the rating + origin fields kept, the summariser's per-day Parquet split by
  `(event_type, channel, is_test)` with the mean rating + day-sealing + watermark, and the
  agent's MCP tools (whose mocked domain rejects calls without the forwarded Access JWT or the
  `x-channel: agent` declaration, and 403s catalogue writes from non-admin tokens).
- **Admin enforcement** (`admin.test.ts`) — `isAdmin` as a pure predicate (allowlist parsing,
  case-insensitivity, no substring matches), plus the real app driven with the `ADMIN_EMAILS`
  var overridden per request: POST/PATCH/DELETE on `/whiskeys` must 403 for a non-admin while
  reads and review writes stay open, and `/me` must reflect the decision.
- **Review ownership** (`ownership.test.ts`) — alice and bob at the db seam: two users' reviews
  of one whiskey are separate rows, an upsert replaces only its owner's, a delete cannot remove
  another user's, the tasting log never crosses users, and a catalogue delete cascades exactly
  that whiskey's reviews. HTTP-level cross-user tests aren't possible hermetically (a second
  identity would need a real Access JWT and remote JWKS), but every review write maps identity
  to data through exactly one seam — `identity.sub → user_id`, scoped
  `WHERE whiskey_id = ? AND user_id = ?` in `src/db.ts` — so locking that seam down covers the
  property.
- **Global stream** (`global-stream.test.ts`) — a mixed-actor outbox is drained and **every**
  connected client's stream must carry **all** the frames in order: shared reads mean the live
  feed is one firehose (the relay broadcasts to the one `StreamDO("all")`), the mirror image of
  the todo port's per-user routing test.
- **Schemathesis** — conformance of the running Worker against the committed OpenAPI, via
  `wrangler dev`, fuzzing the whiskey and review bodies and the `/whiskeys/{id}` path parameter
  (its unicode fuzzing is what forced the code-point length validation and the `instr`-based
  search). Two scoped exclusions, both documented in place: `schemathesis.toml` disables the
  "negative data rejection" check on `GET /whiskeys` (negative-mode scalar query params
  serialise identically to valid ones, so it can't be meaningfully probed there — the real
  negative cases are asserted in the unit suite), and the run is limited to the coverage +
  fuzzing phases — the *stateful* phase's linked-scenario write storms trip internal errors in
  miniflare's local D1 simulator (flaky 500s that aren't app logic) and its inferred
  delete→list link false-positives "use after free" on `DELETE /whiskeys/{id}/review` vs
  `GET /whiskeys/{id}/reviews`. Linked flows run against real D1 in the CI verify smoke.

The structural data-product test is the hermetic stand-in for `datacontract test`: local R2 has
no S3 endpoint, so the real contract test runs post-deploy (below).

## Post-deploy verification (CI `verify` job)

After `task deploy`, CI smoke-tests the **deployed** stack end to end as the dev fallback
identity (an admin, per the deployed `ADMIN_EMAILS` default), declaring `X-Test: true` on every
write so smoke traffic lands marked as test — create ×3 whiskeys (asserting the contract
shape), search, PUT a review twice (asserting the upsert replaced rather than duplicated, and
the average moved), the global SSE feed within the relay alarm window (including the
duplicate-broadcast race check), cross-process queue delivery to the operational product **with
an explicit no-`name`/no-`notes` assertion (the user-content gate) and an `is_test`/`channel`
origin assertion**, and the Parquet summariser — then runs the real **`datacontract test`**
against both products over R2's S3 API (the endpoint is declared in each contract). See
[deployment](../deployment/index.md).

Once `ACCESS_AUD` is set in production the smoke needs an Access service token — see the
caveat in [productionising](../productionising/index.md).
