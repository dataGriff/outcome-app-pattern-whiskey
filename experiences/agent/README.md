# experiences/agent — MCP agent experience

The **agent** channel: the one whiskey API exposed as MCP tools
(`search_whiskeys`, `get_whiskey`, `list_reviews`, `review_whiskey`,
`delete_my_review`, `my_reviews`, and the admin-gated `add_whiskey`) over
streamable-http (`/mcp`) and legacy SSE (`/sse`), backed by a SQLite Durable
Object for session persistence. The caller's Access JWT is forwarded on every
domain call, so the reviews the tools write are the caller's own — and a
non-admin's `add_whiskey` surfaces the API's 403 honestly.

Canonical documentation — the tools, endpoints, local dev, and how to interact with the
**deployed** MCP agent — lives in
[`docs/experiences/index.md`](../../docs/experiences/index.md#agent-experiencesagent).
