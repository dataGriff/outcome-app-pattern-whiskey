# Contracts

Authored and owned **in this repo** — the whiskey domain deliberately diverges from the todo
port's and the source repo's domains, so these contracts are the source of truth here, not
copies. The implementation is kept conformant to them; the drift gates are in
[testing](../testing/index.md).

- `domain/contracts/api/whiskey-service.openapi.yaml` — the HTTP surface (source of truth):
  the browse/search catalogue (`GET /whiskeys` with `q`/`region`/`type`/`limit`), admin-gated
  catalogue writes (POST/PATCH/DELETE, documented 403), shared review reads
  (`GET /whiskeys/{id}/reviews`), the per-user review upsert
  (`PUT /whiskeys/{id}/review` — 201 on create, 200 on replace) and delete, the caller's
  tasting log (`GET /reviews`), the `/me` admin hint, and the authenticated global SSE feed.
  Server handler types and the mobile typed client are both generated from it
  (`task gen:types`).
- `domain/contracts/api/whiskey-service.asyncapi.yaml` — the event channel: one snapshot-shaped
  `WhiskeyEvent` message with a `type` discriminant (`whiskey.created` / `whiskey.updated` /
  `whiskey.deleted` / `review.created` / `review.updated` / `review.deleted`). The snapshot
  carries the acting user (`user_id` — reviewer on review.*, admin on whiskey.*), the rating,
  and the origin dimensions: `channel` (which experience performed the mutation —
  `web`/`mobile`/`agent`/`api`, self-declared via the `X-Channel` request header) and `is_test`
  (declared via `X-Test`). The whiskey `name` and review `notes` are transport-only.
- `domain/contracts/data/whiskey-operational.contract.yaml` — raw JSONL product (operational
  awareness): `{event_type, whiskey_id, review_id, user_id, rating, timestamp, channel,
  is_test}`. Deliberately excludes the whiskey name, the review notes, and any email — no user
  content in the long-retention layer. Storage location
  `s3://whiskey-data/whiskey-operational/**/*.jsonl`.
- `domain/contracts/data/whiskey-performance.contract.yaml` — curated Parquet product (activity
  and rating trends per day, split by channel and traffic kind):
  `{date, event_type, channel, is_test, count, avg_rating}` — `avg_rating` is the mean rating
  carried on the aggregated review events, null on whiskey.* rows. Storage location
  `s3://whiskey-data/whiskey-performance/**/*.parquet`.
- `domain/events/whiskey-event.schema.json` — CloudEvent payload schema (the authoritative copy
  also lives inline in the AsyncAPI contract).

The two data contracts are verified against the real R2 objects with `datacontract test`
post-deploy (over R2's S3 API — the endpoint is declared in each contract). For the deeper
rationale on contract-first and evolution, see the source repo's
[contracts guide](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/contracts/index.md).
