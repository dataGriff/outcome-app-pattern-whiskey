import { verifyAccessJwt } from "@whiskey/access-jwt";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// MCP SDK 1.29's tool() types are built against zod v3; `agents` pulls zod v4,
// and the two can't be deduped. Use the v3-compatible surface (shipped by the
// v4 package) at runtime so schema validation works.
import { z } from "zod/v3";
import type { Env } from "./env";

const DOMAIN = "https://behaviour-service";

const ACCESS_HEADER = "cf-access-jwt-assertion";

/** Per-session props, captured at the transport boundary and forwarded on
 * every domain call: the caller's Access JWT (so the reviews the tools write
 * are the caller's own, and catalogue writes carry the caller's admin
 * standing) and their X-Test declaration (so test traffic through the agent
 * stays marked in the data products). */
interface Props extends Record<string, unknown> {
  accessToken?: string;
  isTest?: boolean;
}

function extractToken(request: Request): string | undefined {
  const assertion = request.headers.get(ACCESS_HEADER);
  if (assertion) return assertion;
  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return undefined;
}

type ToolContent = { content: { type: "text"; text: string }[]; isError?: boolean };
/** A concrete, non-generic view of McpServer.tool for the parametered tools.
 * The SDK's generic ShapeOutput inference recurses infinitely across the split
 * zod versions (TS2589); pinning the signature here stops instantiation without
 * changing runtime behaviour — the zod schemas still validate the arguments. */
type ParametricTool<Args> = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  cb: (args: Args) => Promise<ToolContent>,
) => void;

/** The agent channel: the one whiskey API exposed as MCP tools, so an LLM
 * client drives the same domain the web and mobile channels do — as the same
 * user. Seven tools over the identical endpoints, forwarding the caller's
 * Access JWT on every call. add_whiskey is admin-gated by the API itself —
 * the tool just surfaces the 403 honestly. */
export class WhiskeyAgent extends McpAgent<Env, unknown, Props> {
  server = new McpServer({ name: "whiskey-domain", version: "1.0.0" });

  async init() {
    const api = this.env.DOMAIN_API;
    // Read the token per call, not at init: the session outlives the
    // initializing request and later calls may carry a refreshed JWT.
    const headers = (): Record<string, string> => {
      const token = this.props?.accessToken;
      return {
        "content-type": "application/json",
        "x-channel": "agent",
        ...(token ? { [ACCESS_HEADER]: token } : {}),
        ...(this.props?.isTest ? { "x-test": "true" } : {}),
      };
    };

    const rateLimited = (r: Response): ToolContent | null => {
      if (r.status !== 429) return null;
      const retry = r.headers.get("Retry-After") ?? "60";
      return {
        content: [{ type: "text", text: `Rate limited: too many whiskey writes. Retry after ${retry} seconds.` }],
        isError: true,
      };
    };

    (this.server.tool as unknown as ParametricTool<{ q?: string; region?: string; type?: string; limit?: number }>)(
      "search_whiskeys",
      "Browse or search the shared whiskey inventory (GET /whiskeys). q substring-matches name and distillery; region/type filter exactly. Each result carries avg_rating and review_count.",
      {
        q: z.string().optional(),
        region: z.string().optional(),
        type: z.string().optional(),
        limit: z.number().optional(),
      },
      async ({ q, region, type, limit }) => {
        const params = new URLSearchParams();
        if (q !== undefined) params.set("q", q);
        if (region !== undefined) params.set("region", region);
        if (type !== undefined) params.set("type", type);
        if (limit !== undefined) params.set("limit", String(limit));
        const qs = params.size > 0 ? `?${params}` : "";
        const r = await api.fetch(`${DOMAIN}/whiskeys${qs}`, { headers: headers() });
        return { content: [{ type: "text", text: await r.text() }] };
      },
    );

    (this.server.tool as unknown as ParametricTool<{ id: string }>)(
      "get_whiskey",
      "Look one whiskey up by id, with its average rating and review count (GET /whiskeys/{id}).",
      { id: z.string() },
      async ({ id }) => {
        const r = await api.fetch(`${DOMAIN}/whiskeys/${id}`, { headers: headers() });
        return { content: [{ type: "text", text: await r.text() }] };
      },
    );

    (this.server.tool as unknown as ParametricTool<{ id: string }>)(
      "list_reviews",
      "Every user's reviews of a whiskey, newest first (GET /whiskeys/{id}/reviews). Reviews are shared reads — this is the discovery surface.",
      { id: z.string() },
      async ({ id }) => {
        const r = await api.fetch(`${DOMAIN}/whiskeys/${id}/reviews`, { headers: headers() });
        return { content: [{ type: "text", text: await r.text() }] };
      },
    );

    (this.server.tool as unknown as ParametricTool<{ id: string; rating: number; notes?: string }>)(
      "review_whiskey",
      "Create or replace the calling user's review of a whiskey (PUT /whiskeys/{id}/review). One review per user per whiskey — reviewing again replaces it.",
      { id: z.string(), rating: z.number().int().min(1).max(5), notes: z.string().max(2000).optional() },
      async ({ id, rating, notes }) => {
        const r = await api.fetch(`${DOMAIN}/whiskeys/${id}/review`, {
          method: "PUT",
          headers: headers(),
          body: JSON.stringify({ rating, ...(notes !== undefined ? { notes } : {}) }),
        });
        return rateLimited(r) ?? { content: [{ type: "text", text: await r.text() }] };
      },
    );

    (this.server.tool as unknown as ParametricTool<{ id: string }>)(
      "delete_my_review",
      "Delete the calling user's review of a whiskey (DELETE /whiskeys/{id}/review).",
      { id: z.string() },
      async ({ id }) => {
        const r = await api.fetch(`${DOMAIN}/whiskeys/${id}/review`, {
          method: "DELETE",
          headers: headers(),
        });
        const limited = rateLimited(r);
        if (limited) return limited;
        if (r.status === 204) {
          return { content: [{ type: "text", text: JSON.stringify({ deleted: true, whiskey_id: id }) }] };
        }
        return { content: [{ type: "text", text: await r.text() }] };
      },
    );

    this.server.tool(
      "my_reviews",
      "The calling user's reviews — their tasting log, newest first (GET /reviews).",
      async () => {
        const r = await api.fetch(`${DOMAIN}/reviews`, { headers: headers() });
        return { content: [{ type: "text", text: await r.text() }] };
      },
    );

    (this.server.tool as unknown as ParametricTool<{
      name: string;
      distillery: string;
      type: string;
      region?: string;
      abv?: number;
      age_years?: number;
      description?: string;
    }>)(
      "add_whiskey",
      "Add a whiskey to the shared inventory (POST /whiskeys). Admin only — the API rejects non-admin callers with a 403.",
      {
        name: z.string().min(1).max(256),
        distillery: z.string().min(1).max(256),
        type: z.string().min(1).max(64),
        region: z.string().max(128).optional(),
        abv: z.number().min(0).max(100).optional(),
        age_years: z.number().int().min(1).max(100).optional(),
        description: z.string().max(2000).optional(),
      },
      async (fields) => {
        const r = await api.fetch(`${DOMAIN}/whiskeys`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(fields),
        });
        return rateLimited(r) ?? { content: [{ type: "text", text: await r.text() }], ...(r.status === 403 ? { isError: true } : {}) };
      },
    );
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const isTransport =
      url.pathname === "/sse" || url.pathname === "/sse/message" || url.pathname === "/mcp";

    // Gate the MCP transports behind Access. When /mcp is fronted by Access
    // acting as the OAuth provider, MCP clients (Claude, Inspector, the AI
    // Playground) complete the browser auth flow and present the resulting JWT;
    // we validate it here. Inert until ACCESS_AUD is set. See docs/security.
    if (isTransport) {
      const auth = await verifyAccessJwt(request, {
        teamDomain: env.ACCESS_TEAM_DOMAIN,
        aud: env.ACCESS_AUD,
      });
      if (auth.status === "unauthorized") {
        return new Response("unauthorized", { status: 401 });
      }
      // Hand the raw token and the test declaration to the agent session
      // (McpAgent surfaces ctx.props as this.props) so every tool call acts as
      // the caller, not the worker.
      (ctx as ExecutionContext & { props: Props }).props = {
        accessToken: extractToken(request),
        isTest: request.headers.get("x-test") === "true",
      };
    }

    if (url.pathname === "/sse" || url.pathname === "/sse/message") {
      return WhiskeyAgent.serveSSE("/sse").fetch(request, env, ctx);
    }
    if (url.pathname === "/mcp") {
      return WhiskeyAgent.serve("/mcp").fetch(request, env, ctx);
    }
    return new Response("whiskey-agent — MCP on /mcp (streamable-http) and /sse", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
