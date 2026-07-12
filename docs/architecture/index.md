# Architecture

The [outcome-app-pattern](https://github.com/dataGriff/outcome-app-pattern) — a
**source-aligned, API-first, multichannel domain** — on Cloudflare's free plan as a
**whiskey inventory + review domain**. The structure is unchanged from the source and from the
[Cloudflare todo port](https://github.com/dataGriff/outcome-app-pattern-cloudflare) this repo
replicates: the three zones, the naming rules, and the contract-first order of work all carry
over. What's deliberately swapped is the domain — chosen to exercise two axes the todo domain
lacked: a **role model** (the catalogue is admin-curated) and **shared-read data** (everyone
sees the same inventory and everyone's reviews; only review *writes* are owner-scoped).

## The pattern

The logical shape, independent of any platform — the same topology as the
[source repo](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/architecture/index.md),
with this repo's domain in the boxes:

```mermaid
flowchart TB
  user([PUT /whiskeys/id/review]) --> api
  subgraph domain["domain/ — the source-aligned core"]
    api[Whiskey API]
    store[("Operational store<br/>shared whiskeys + per-user reviews + outbox")]
    relay[Relay]
    api -->|one transaction| store --> relay
  end
  subgraph platform["platform/ — infrastructure + analytics"]
    events{{Event broker}}
    streaming[Streaming]
    raw[("Object storage<br/>whiskey-operational · raw")]
    summariser[Summariser]
    curated[("Object storage<br/>whiskey-performance · curated")]
    viz[Visualisation]
    events --> streaming --> raw --> summariser --> curated --> viz
  end
  subgraph experiences["experiences/ — one API, many channels"]
    web[web]
    mobile[mobile]
    agent[agent]
  end
  relay -->|whiskey.* / review.* events| events
  events -. global SSE bridge .-> api
  web & mobile & agent -->|call the one API as the user| api
  api -. live global SSE .-> experiences
```

## The three zones

| Zone | Owns |
| --- | --- |
| `domain/` | The whiskey Worker, the D1 operational store (shared catalogue + per-user reviews) + outbox, the relay Durable Object, all contracts, and the event schema. |
| `experiences/` | One directory per channel — `web`, `mobile`, `agent` — each consuming the one API as the authenticated caller. See [experiences](../experiences/index.md). |
| `platform/` | The queue consumer (→ raw JSONL, name/notes stripped), the summariser (→ curated Parquet with the mean rating), and the visualisation page. See [data products](../data-products/index.md). |

## This implementation

The same pattern, realised on Cloudflare — identical topology to [the pattern](#the-pattern)
above, concrete primitives in each box (Workers, D1, Queues, R2, …). The relay fans out to the
Queue **and** to one global `StreamDO` (`idFromName("all")`): the catalogue and its reviews are
shared reads, so every connected client sees the same live activity — a firehose, not per-user
routing:

```mermaid
flowchart TB
  user([PUT /whiskeys/id/review]) --> api
  subgraph domain["domain/ — the source-aligned core"]
    api["Whiskey API<br/>Worker · Hono"]
    store[("D1<br/>whiskeys (shared) + reviews (per user) + outbox · atomic batch()")]
    relay["Relay<br/>OutboxRelayDO · alarms"]
    api -->|one transaction| store --> relay
  end
  subgraph platform["platform/ — infrastructure + analytics"]
    events{{"Queue · whiskey-events"}}
    streaming["Streaming<br/>queue consumer · strips name/notes"]
    raw[("R2<br/>whiskey-operational · JSONL")]
    summariser["Summariser<br/>cron scheduled()"]
    curated[("R2<br/>whiskey-performance · Parquet")]
    viz["Visualisation<br/>static page + /products/*"]
    events --> streaming --> raw --> summariser --> curated --> viz
  end
  subgraph experiences["experiences/ — one API, many channels"]
    web["web · whiskey-web Worker"]
    mobile["mobile · Expo/RN"]
    agent["agent · whiskey-agent · MCP http"]
  end
  relay -->|whiskey.* / review.* events| events
  events -. "global SSE · one StreamDO (all)" .-> api
  web & mobile & agent -->|call the one API as the user| api
  api -. live global SSE .-> experiences
```

Every role keeps its name; only the implementation underneath is swapped (role-named bindings,
honest implementation names in `wrangler.jsonc`):

| Pattern role | Source implementation | Cloudflare implementation |
| --- | --- | --- |
| behaviour API | FastAPI | `whiskey-behaviour-service` Worker (Hono) |
| operational-store | Postgres | D1 `whiskey` — shared `whiskeys` + per-user `reviews` (UNIQUE per user/whiskey); one atomic `batch()` is the outbox transaction |
| relay | asyncpg loop | `OutboxRelayDO` Durable Object (poke on write + alarm backstop + prune) |
| events | NATS | Queue `whiskey-events` |
| SSE bridge | in-API NATS subscriber | **one global** `StreamDO` (`idFromName("all")`) — shared reads need fan-out, not isolation |
| streaming | bento | queue consumer → JSONL to R2 (strips the whiskey name and review notes — no user content in the analytical layer) |
| object-storage | SeaweedFS (S3) | R2 bucket `whiskey-data` |
| summariser | pandas loop | cron `scheduled()` → Parquet (counts + mean rating) |
| visualisation | Streamlit | static page + `/products/*` read endpoints |
| web experience | Flask | `whiskey-web` Worker (static assets + same-origin proxy, JWT forwarded on every call) |
| mobile experience | Expo/React Native | unchanged (points at the deployed API; bearer-auth SSE reader) |
| agent experience | MCP server (stdio) | `whiskey-agent` Worker (MCP over streamable-http, caller JWT forwarded) |
| identity | — (source is open) | Cloudflare Access issues JWTs; every Worker validates them with the shared `access-jwt` verifier. |
| authorisation (this swap's addition) | — | `requireAdmin` over the `ADMIN_EMAILS` allowlist gates the catalogue writes; review writes are ownership-scoped (`sub` → `user_id`). See [security](../security/index.md). |

## What the domain swap forced

The interesting decisions this replication makes — the ways a two-entity, mixed-ownership
domain bends the per-user pattern without breaking it:

- **A role model appears.** The todo domain had authentication but no authorisation: every
  caller owned their rows and that was the whole story. A curated catalogue splits *who may
  call* from *whose rows these are*: `requireAdmin` (an `ADMIN_EMAILS` email allowlist, checked
  after `requireAuth`, before the rate limiter) gates POST/PATCH/DELETE on `/whiskeys`, while
  reads stay open to every authenticated caller. `/me` exposes the decision so UIs can adapt;
  enforcement never leaves the server.
- **Ownership becomes a pair, not a row filter.** A review is keyed
  `UNIQUE (whiskey_id, user_id)` and written through `PUT /whiskeys/{id}/review` — an upsert,
  so "one review per user per whiskey" holds by construction and the average rating stays
  honest. Review writes scope `WHERE whiskey_id = ? AND user_id = ?`; review *reads* are
  deliberately unscoped (they are the discovery surface). No review id ever needs to cross
  users for a write.
- **The SSE bridge inverts.** Per-user data forced the todo port into one `StreamDO` per user
  (isolation by construction). Shared-read data forces the opposite: one global `StreamDO`
  (`idFromName("all")`), because every client is entitled to every event — fan-out, not
  isolation, is the requirement. The relay broadcasts each drained event to that one object.
- **The analytical PII stance widens.** Two kinds of user content ride the transport for live
  UI (the whiskey `name`, the review `notes`); the consumer strips both by explicit field
  picks. The `rating` stays — it's the one analytical measure a review carries, and the curated
  product gains a `avg_rating` column from it.
- **Cascades enter the transaction.** Deleting a whiskey removes its reviews in the same atomic
  `batch()` as the outbox row — the shared entity owns its dependents' lifecycle.

The **platform zone stays one Worker** exactly as in the todo port: the streaming consumer
(`queue()`), the summariser (`scheduled()` cron), the products read surface, and the static
visualisation all live in the one `whiskey-data-products` Worker, sharing the R2 binding and
deploying together. R2 is managed (created by `task bootstrap:cloud`), and the operational
store's schema lives in D1 migrations under `domain/`, not the platform zone. Same roles, fewer
moving parts. The platform-swap analysis (D1 clocks, Durable Object relay, single-consumer
queues) is unchanged from the todo port — see its
[architecture doc](https://github.com/dataGriff/outcome-app-pattern-cloudflare/blob/main/docs/architecture/index.md).
