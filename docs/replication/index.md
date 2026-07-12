# Replication

This repo is a **second-generation replication**: the
[Cloudflare todo port](https://github.com/dataGriff/outcome-app-pattern-cloudflare) (itself the
source pattern's platform-swap dry run) lifted onto a new domain — a whiskey inventory +
review domain. The platform stays put; the domain swap is chosen to exercise touchpoints the
todo domain couldn't:

- **Two entities with different ownership** (a shared, admin-curated catalogue + per-user
  reviews) instead of one per-user entity — which pulls a **role model** (`requireAdmin` over
  `ADMIN_EMAILS`), an **upsert write shape** (one review per user per whiskey), and an
  **in-transaction cascade** (whiskey delete removes its reviews) into the pattern.
- **Shared reads** flip the SSE bridge from one Durable Object per user to **one global
  stream** — demonstrating that the pattern's isolation-by-construction was a consequence of
  the todo domain's ownership model, not a fixed feature of the topology.
- **A richer analytical measure** (the rating) rides the events into both data products, while
  the user-content bar widens to two fields (whiskey name, review notes).

The verdict from the first dry run holds again: the structure (zones, roles, contract-first
order of work) carried over unchanged; only the domain-specific touchpoints were swapped, and
each swap forced an honest decision rather than a workaround. See the
[architecture role mapping](../architecture/index.md#this-implementation) for what changed and why.

The canonical lift-out guide lives in the source repo:

- **[Replicating this pattern for your own domain](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/replication/index.md)** —
  the three zones, the order of work, the naming rules, the exact domain-specific touchpoints to
  swap, and the "Porting to a different platform" section.
