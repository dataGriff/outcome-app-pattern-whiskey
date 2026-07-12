# AGENTS.md

The canonical working agreement for anyone — human or agent — changing this repo.
Keep it thin: durable rules live here, everything else routes through
[`docs/index.md`](docs/index.md).

## What this repo is

The [outcome-app-pattern](https://github.com/dataGriff/outcome-app-pattern) reference — a
**source-aligned, API-first, multichannel domain** — replicated from the
[Cloudflare port](https://github.com/dataGriff/outcome-app-pattern-cloudflare) as a **whiskey
inventory + review domain** on Cloudflare's free plan, in TypeScript. Same pattern, same zones,
same roles; only the domain changes — chosen to add a **role model** (admin-curated catalogue
via an `ADMIN_EMAILS` allowlist) and **shared-read data** (everyone's reviews are the discovery
surface; review writes stay owner-scoped, one per user per whiskey; the SSE feed is one global
stream). `domain/` owns the whiskey Worker + contracts + events; `experiences/` (web, mobile,
agent) consume the one API as the authenticated caller; `platform/` runs the queue consumer,
summariser, and visualisation over content-free data products. See
[`docs/architecture/`](docs/architecture/index.md).

## Working agreement

- **Contract-first.** The contracts in `domain/contracts/` are authored and owned here (the
  whiskey domain diverges from the todo and colour domains by design). Keep the implementation
  conformant to them. See [`docs/contracts/`](docs/contracts/index.md).
- **Test-driven.** The hermetic suite plus the post-deploy `datacontract test` are the drift
  gates — keep them green. See [`docs/testing/`](docs/testing/index.md).
- **One `task ci` / `task deploy`.** Agents, developers, and CI run the *same* Taskfile targets
  — never duplicate a lint/test/build/deploy command across contexts.
- **Multi-process local dev.** Each Worker runs its own `wrangler dev` on a distinct
  `--port`/`--inspector-port`; `task up` wires them via the local dev registry. See
  [`docs/development/`](docs/development/index.md).
- **Conventional commits** (`feat:`, `fix:`, `docs:`, `chore:`).
- **Role-named bindings, honest implementation names** in `wrangler.jsonc` — see the role
  mapping in [`docs/architecture/`](docs/architecture/index.md).

## Documentation hub

All topics live in **[`docs/index.md`](docs/index.md)** — route through it. Entry files (this
one, `README.md`) stay thin and point there; the fanned-out documentation lives in
`docs/{topic}/index.md`.

## Keeping docs correct

When something changes, update the matching topic so the docs stay true:

| You changed… | Update… |
| --- | --- |
| A role → Cloudflare primitive mapping, or the zones | [`docs/architecture/`](docs/architecture/index.md) |
| A contract | [`docs/contracts/`](docs/contracts/index.md) |
| Local dev, ports, or a Taskfile target | [`docs/development/`](docs/development/index.md) |
| A test or conformance gate | [`docs/testing/`](docs/testing/index.md) |
| The R2 storage layout / summariser / watermark | [`docs/data-products/`](docs/data-products/index.md) |
| A channel (web / mobile / agent) or the deployed agent's endpoints | [`docs/experiences/`](docs/experiences/index.md) |
| Authentication or the admin model (Cloudflare Access, the shared JWT verifier, ADMIN_EMAILS, an enforcement point) | [`docs/security/`](docs/security/index.md) |
| The deploy flow, cloud setup, or CI secrets/vars | [`docs/deployment/`](docs/deployment/index.md) |
