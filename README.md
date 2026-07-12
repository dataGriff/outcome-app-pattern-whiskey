# outcome-app-pattern-whiskey

The [outcome-app-pattern](https://github.com/dataGriff/outcome-app-pattern) reference —
a **source-aligned, API-first, multichannel domain** — replicated from the
[Cloudflare port](https://github.com/dataGriff/outcome-app-pattern-cloudflare) as a
**whiskey inventory + review domain**, in TypeScript, entirely on **Cloudflare's free plan**.

Same pattern, same platform; only the domain changes — and this domain is chosen to exercise
two axes the todo domain deliberately lacked: a **role model** (the inventory is an
admin-curated catalogue — only allowlisted admins add, edit or remove whiskeys) and
**shared-read data** (everyone browses the same catalogue and everyone's reviews — that is the
discovery surface — while review *writes* stay owner-scoped, one review per user per whiskey).
The live feed flips accordingly: from the todo domain's one-SSE-stream-per-user to a single
global stream, because there is nothing per-user to isolate in shared reads. Every role keeps
its name; the full role → Cloudflare mapping is in [docs/architecture](docs/architecture/index.md).

## The pattern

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
  events -. global SSE · one StreamDO .-> api
  web & mobile & agent -->|call the one API as the user| api
  api -. live global SSE .-> experiences
```

The same shape as the [source pattern](https://github.com/dataGriff/outcome-app-pattern) — only
the domain in the boxes differs. See [docs/architecture](docs/architecture/index.md).

## Run it locally

One command brings up all four workers, each on its own port, wired by Wrangler's
local dev registry (service bindings **and** cross-process queue delivery):

```bash
npm ci
task up      # domain :8787  data-products :8788  web :8789  agent :8790
```

With Cloudflare Access unprovisioned (the default), every request acts as the fixed dev
identity — which the local `ADMIN_EMAILS` default marks as an admin, so the whole surface
(catalogue writes included) runs locally with no tokens. Open the web channel at
http://localhost:8789, seed a dram with `task post:api`, run the mobile app with
`task run:mobile`, or point an MCP client at http://localhost:8790/mcp. `task ci` runs the
whole hermetic suite. Full local-dev detail is in [docs/development](docs/development/index.md).

## Documentation

All documentation is indexed in **[docs/index.md](docs/index.md)** — the canonical topic
router for humans and agents. Start there for:

- [Architecture](docs/architecture/index.md) — the pattern, the three zones, the role mapping.
- [Contracts](docs/contracts/index.md) — the OpenAPI, AsyncAPI, and data contracts.
- [Development](docs/development/index.md) — multi-process local dev and the Taskfile.
- [Testing](docs/testing/index.md) — the hermetic suite and the post-deploy `datacontract test`.
- [Data products](docs/data-products/index.md) — the R2 storage model and incremental summariser.
- [Experiences](docs/experiences/index.md) — web, mobile, agent — and the deployed MCP agent.
- [Security](docs/security/index.md) — Cloudflare Access, the admin allowlist, the ownership model.
- [Deployment](docs/deployment/index.md) — cloud setup, CI secrets/vars, deploy + verify.
- [Productionising](docs/productionising/index.md) · [Replication](docs/replication/index.md).

Agents: the working agreement is [AGENTS.md](AGENTS.md).
