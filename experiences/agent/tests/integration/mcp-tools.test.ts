/** Drives the agent worker over the real MCP streamable-http transport: a full
 * initialize handshake, then tools/list and tools/call for each of the seven
 * tools. The DOMAIN_API service binding is mocked (see vitest.config.ts) with a
 * user-aware store that 401s unless the agent forwarded the caller's Access
 * JWT and 403s catalogue writes from non-admin tokens — so this proves the
 * McpAgent wiring, tool registration, the API mapping AND the identity
 * forwarding (including the admin 403 surfacing) end to end. */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const MCP = "https://agent/mcp";
// Tokens the transport requests carry; Access is unprovisioned in tests so
// they aren't validated — but the agent must still forward them to the domain
// (the mock rejects calls without one, and only "admin-jwt" may curate).
const ADMIN_TOKEN = "admin-jwt";
const USER_TOKEN = "test-user-jwt";

function headersFor(token: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "cf-access-jwt-assertion": token,
  };
}

/** Parse a JSON-RPC reply whether it comes back as plain JSON or SSE frames. */
async function rpcResult(resp: Response): Promise<any> {
  const text = await resp.text();
  const ct = resp.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return line ? JSON.parse(line.slice(5).trim()) : null;
  }
  return JSON.parse(text);
}

async function initSession(token: string): Promise<string> {
  const resp = await SELF.fetch(MCP, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }),
  });
  const sid = resp.headers.get("mcp-session-id");
  expect(sid).toBeTruthy();
  await SELF.fetch(MCP, {
    method: "POST",
    headers: { ...headersFor(token), "mcp-session-id": sid! },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  return sid!;
}

async function call(token: string, sid: string, id: number, method: string, params: unknown): Promise<any> {
  const resp = await SELF.fetch(MCP, {
    method: "POST",
    headers: { ...headersFor(token), "mcp-session-id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return rpcResult(resp);
}

const toolText = (result: any) => JSON.parse(result.result.content[0].text);

describe("whiskey agent MCP tools", () => {
  it("lists seven tools and drives the whiskey API through each as the caller", async () => {
    const admin = await initSession(ADMIN_TOKEN);

    const tools = await call(ADMIN_TOKEN, admin, 2, "tools/list", {});
    const names = tools.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      "add_whiskey",
      "delete_my_review",
      "get_whiskey",
      "list_reviews",
      "my_reviews",
      "review_whiskey",
      "search_whiskeys",
    ]);

    // The mock 401s without the forwarded JWT and 403s non-admin catalogue
    // writes, so a successful add proves both forwardings at once.
    const added = toolText(
      await call(ADMIN_TOKEN, admin, 3, "tools/call", {
        name: "add_whiskey",
        arguments: { name: "Penderyn Legend", distillery: "Penderyn", type: "single malt", abv: 41 },
      }),
    );
    expect(added.name).toBe("Penderyn Legend");
    expect(added.review_count).toBe(0);

    const found = toolText(
      await call(ADMIN_TOKEN, admin, 4, "tools/call", { name: "search_whiskeys", arguments: { q: "penderyn" } }),
    );
    expect(found.map((w: { id: string }) => w.id)).toContain(added.id);

    const reviewed = toolText(
      await call(ADMIN_TOKEN, admin, 5, "tools/call", {
        name: "review_whiskey",
        arguments: { id: added.id, rating: 4, notes: "honeyed" },
      }),
    );
    expect(reviewed.rating).toBe(4);

    const one = toolText(
      await call(ADMIN_TOKEN, admin, 6, "tools/call", { name: "get_whiskey", arguments: { id: added.id } }),
    );
    expect(one.avg_rating).toBe(4);
    expect(one.review_count).toBe(1);

    const all = toolText(
      await call(ADMIN_TOKEN, admin, 7, "tools/call", { name: "list_reviews", arguments: { id: added.id } }),
    );
    expect(all).toHaveLength(1);

    const mine = toolText(await call(ADMIN_TOKEN, admin, 8, "tools/call", { name: "my_reviews", arguments: {} }));
    expect(mine.map((r: { whiskey_id: string }) => r.whiskey_id)).toContain(added.id);

    const deleted = toolText(
      await call(ADMIN_TOKEN, admin, 9, "tools/call", { name: "delete_my_review", arguments: { id: added.id } }),
    );
    expect(deleted).toEqual({ deleted: true, whiskey_id: added.id });

    const after = toolText(
      await call(ADMIN_TOKEN, admin, 10, "tools/call", { name: "get_whiskey", arguments: { id: added.id } }),
    );
    expect(after.review_count).toBe(0);
  });

  it("surfaces the API's 403 when a non-admin tries to curate the catalogue — but can still review", async () => {
    const user = await initSession(USER_TOKEN);

    const refused = await call(USER_TOKEN, user, 2, "tools/call", {
      name: "add_whiskey",
      arguments: { name: "Sneaky Dram", distillery: "Nope", type: "blend" },
    });
    expect(refused.result.isError).toBe(true);
    expect(JSON.parse(refused.result.content[0].text)).toEqual({ detail: "admin only" });

    // The same non-admin session can search and review — reviews aren't gated.
    const found = toolText(
      await call(USER_TOKEN, user, 3, "tools/call", { name: "search_whiskeys", arguments: { q: "penderyn" } }),
    );
    expect(found.length).toBeGreaterThan(0);
    const reviewed = toolText(
      await call(USER_TOKEN, user, 4, "tools/call", {
        name: "review_whiskey",
        arguments: { id: found[0].id, rating: 5 },
      }),
    );
    expect(reviewed.user_id).toBe(USER_TOKEN);
  });
});
