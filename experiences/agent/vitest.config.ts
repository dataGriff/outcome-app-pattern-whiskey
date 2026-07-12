import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// A stand-in whiskey API so the agent's tools can be exercised without the
// real domain worker. User-aware: it refuses calls without a forwarded Access
// JWT header (proving the agent forwards it) and keys reviews by that token,
// mirroring the real ownership scoping; the token "admin-jwt" is the one
// allowlisted admin, so catalogue writes prove the 403 surfaces too. It also
// refuses calls that don't self-identify as the agent channel (proving the
// X-Channel declaration). Module-scoped, mutated only by the one test.
interface Whiskey {
  id: string;
  name: string;
  distillery: string;
  region: string | null;
  type: string;
  abv: number | null;
  age_years: number | null;
  description: string | null;
  created_at: string;
  updated_at: string;
}

interface Review {
  id: string;
  whiskey_id: string;
  user_id: string;
  rating: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

const ADMIN_TOKEN = "admin-jwt";
const whiskeys: Whiskey[] = [];
const reviews: Review[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const withAggregates = (w: Whiskey) => {
  const own = reviews.filter((r) => r.whiskey_id === w.id);
  return {
    ...w,
    avg_rating: own.length ? own.reduce((s, r) => s + r.rating, 0) / own.length : null,
    review_count: own.length,
  };
};

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        serviceBindings: {
          async DOMAIN_API(request) {
            const token = request.headers.get("cf-access-jwt-assertion");
            if (!token) return json({ detail: "unauthorized" }, 401);
            if (request.headers.get("x-channel") !== "agent") {
              return json({ detail: "expected x-channel: agent" }, 400);
            }
            const url = new URL(request.url);
            if (url.pathname === "/whiskeys" && request.method === "POST") {
              if (token !== ADMIN_TOKEN) return json({ detail: "admin only" }, 403);
              const fields = (await request.json()) as Partial<Whiskey> & {
                name: string;
                distillery: string;
                type: string;
              };
              const whiskey: Whiskey = {
                id: crypto.randomUUID(),
                name: fields.name,
                distillery: fields.distillery,
                region: fields.region ?? null,
                type: fields.type,
                abv: fields.abv ?? null,
                age_years: fields.age_years ?? null,
                description: fields.description ?? null,
                created_at: "2026-07-08T10:00:00.000Z",
                updated_at: "2026-07-08T10:00:00.000Z",
              };
              whiskeys.unshift(whiskey);
              return json(withAggregates(whiskey), 201);
            }
            if (url.pathname === "/whiskeys" && request.method === "GET") {
              const q = url.searchParams.get("q")?.toLowerCase();
              const limit = Number(url.searchParams.get("limit") ?? "100");
              const filtered =
                q === undefined
                  ? whiskeys
                  : whiskeys.filter(
                      (w) => w.name.toLowerCase().includes(q) || w.distillery.toLowerCase().includes(q),
                    );
              return json(filtered.slice(0, limit).map(withAggregates));
            }
            if (url.pathname === "/reviews" && request.method === "GET") {
              return json(reviews.filter((r) => r.user_id === token));
            }
            const one = url.pathname.match(/^\/whiskeys\/([^/]+)$/);
            if (one && request.method === "GET") {
              const whiskey = whiskeys.find((w) => w.id === one[1]);
              return whiskey ? json(withAggregates(whiskey)) : json({ detail: "not found" }, 404);
            }
            const reviewsPath = url.pathname.match(/^\/whiskeys\/([^/]+)\/reviews$/);
            if (reviewsPath && request.method === "GET") {
              if (!whiskeys.some((w) => w.id === reviewsPath[1])) return json({ detail: "not found" }, 404);
              return json(reviews.filter((r) => r.whiskey_id === reviewsPath[1]));
            }
            const myReview = url.pathname.match(/^\/whiskeys\/([^/]+)\/review$/);
            if (myReview) {
              if (!whiskeys.some((w) => w.id === myReview[1])) return json({ detail: "not found" }, 404);
              const existing = reviews.find((r) => r.whiskey_id === myReview[1] && r.user_id === token);
              if (request.method === "PUT") {
                const body = (await request.json()) as { rating: number; notes?: string };
                if (existing) {
                  existing.rating = body.rating;
                  existing.notes = body.notes ?? null;
                  existing.updated_at = "2026-07-08T11:00:00.000Z";
                  return json(existing);
                }
                const review: Review = {
                  id: crypto.randomUUID(),
                  whiskey_id: myReview[1],
                  user_id: token,
                  rating: body.rating,
                  notes: body.notes ?? null,
                  created_at: "2026-07-08T10:30:00.000Z",
                  updated_at: "2026-07-08T10:30:00.000Z",
                };
                reviews.unshift(review);
                return json(review, 201);
              }
              if (request.method === "DELETE") {
                if (!existing) return json({ detail: "not found" }, 404);
                reviews.splice(reviews.indexOf(existing), 1);
                return new Response(null, { status: 204 });
              }
            }
            return new Response("not found", { status: 404 });
          },
        },
      },
    }),
  ],
});
