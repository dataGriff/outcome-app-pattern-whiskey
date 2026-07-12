import type { AccessIdentity } from "@whiskey/access-jwt";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { parse } from "yaml";
import specText from "../../contracts/api/whiskey-service.openapi.yaml";
import type { components } from "../types/api";
import { isAdmin, requireAdmin, requireAuth } from "./auth";
import {
  createWhiskey,
  deleteMyReview,
  deleteWhiskey,
  getWhiskey,
  listMyReviews,
  listWhiskeyReviews,
  listWhiskeys,
  updateWhiskey,
  upsertReview,
} from "./db";
import type { Env } from "./env";
import { CHANNELS, type Channel, type Origin } from "./event";
import { rateLimit } from "./ratelimit";

type NewWhiskey = components["schemas"]["NewWhiskey"];
type WhiskeyPatch = components["schemas"]["WhiskeyPatch"];
type ReviewPut = components["schemas"]["ReviewPut"];

/** The committed OpenAPI contract, served verbatim at /openapi.json. */
export const openapiDoc = parse(specText) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, unknown> };
};

const DOCS_HTML = `<!doctype html>
<html>
  <head><title>Whiskey Service — API docs</title><meta charset="utf-8"></head>
  <body>
    <div id="swagger-ui"></div>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>SwaggerUIBundle({ url: "/openapi.json", dom_id: "#swagger-ui" });</script>
  </body>
</html>`;

type Ctx = { Bindings: Env; Variables: { identity: AccessIdentity } };

export const app = new Hono<Ctx>();

// Experiences (mobile web export, agents) call the API cross-origin. Expose
// Retry-After so a cross-origin caller can read how long to back off on a 429.
app.use("*", cors({ exposeHeaders: ["Retry-After"] }));

/** Catalogue field bounds, mirroring the contract exactly — the Schemathesis
 * run fuzzes exactly these. name/distillery/type are required non-empty
 * strings; region/description may be empty; abv/age_years are numeric. */
const WHISKEY_FIELDS = ["name", "distillery", "region", "type", "abv", "age_years", "description"];

/** Code-point length, matching JSON Schema's minLength/maxLength semantics —
 * String.prototype.length counts UTF-16 units and over-counts astral chars,
 * which Schemathesis's unicode fuzzing catches. */
function cpLength(s: string): number {
  let n = 0;
  for (const _ of s) n += 1;
  return n;
}

function invalidStringField(
  rec: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): string | null {
  const v = rec[field];
  if (v === undefined) return null;
  if (typeof v !== "string" || cpLength(v) < min || cpLength(v) > max) {
    return `${field} must be a string of ${min}..${max} characters`;
  }
  return null;
}

/** Validate a request body against the contract's NewWhiskey/WhiskeyPatch
 * rules. Returns the invalid-field detail, or null when valid. */
function invalidWhiskeyBody(body: unknown, requireRequired: boolean): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return "body must be a JSON object";
  }
  const rec = body as Record<string, unknown>;
  const unknown = Object.keys(rec).filter((k) => !WHISKEY_FIELDS.includes(k));
  if (unknown.length > 0) return `unknown field: ${unknown[0]}`;
  if (requireRequired) {
    for (const field of ["name", "distillery", "type"]) {
      if (rec[field] === undefined) return `${field} is required`;
    }
  } else if (WHISKEY_FIELDS.every((f) => rec[f] === undefined)) {
    return `at least one of ${WHISKEY_FIELDS.join(" / ")} is required`;
  }
  const stringInvalid =
    invalidStringField(rec, "name", 1, 256) ??
    invalidStringField(rec, "distillery", 1, 256) ??
    invalidStringField(rec, "region", 0, 128) ??
    invalidStringField(rec, "type", 1, 64) ??
    invalidStringField(rec, "description", 0, 2000);
  if (stringInvalid !== null) return stringInvalid;
  if (rec.abv !== undefined) {
    if (typeof rec.abv !== "number" || rec.abv < 0 || rec.abv > 100) {
      return "abv must be a number between 0 and 100";
    }
  }
  if (rec.age_years !== undefined) {
    if (typeof rec.age_years !== "number" || !Number.isInteger(rec.age_years) || rec.age_years < 1 || rec.age_years > 100) {
      return "age_years must be an integer between 1 and 100";
    }
  }
  return null;
}

/** Validate a request body against the contract's ReviewPut rules. */
function invalidReviewBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return "body must be a JSON object";
  }
  const rec = body as Record<string, unknown>;
  const unknown = Object.keys(rec).filter((k) => k !== "rating" && k !== "notes");
  if (unknown.length > 0) return `unknown field: ${unknown[0]}`;
  if (rec.rating === undefined) return "rating is required";
  if (typeof rec.rating !== "number" || !Number.isInteger(rec.rating) || rec.rating < 1 || rec.rating > 5) {
    return "rating must be an integer between 1 and 5";
  }
  if (rec.notes !== undefined) {
    if (typeof rec.notes !== "string" || cpLength(rec.notes) > 2000) {
      return "notes must be a string of at most 2000 characters";
    }
  }
  return null;
}

async function parseBody(c: { req: { json(): Promise<unknown> } }): Promise<unknown | undefined> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/** Analytics dimensions for the mutation's event: which experience performed
 * it (X-Channel, self-declared by the first-party channels; anything else is
 * "api") and whether the caller flagged it as test traffic (X-Test). Recorded,
 * never rejected — hygiene for the data products, not a security boundary. */
function originOf(request: Request): Origin {
  const declared = request.headers.get("x-channel");
  const channel: Channel = (CHANNELS as readonly string[]).includes(declared ?? "")
    ? (declared as Channel)
    : "api";
  return { channel, is_test: request.headers.get("x-test") === "true" };
}

// Auth on every route: reviews are per-user data and the catalogue is gated,
// so nothing is answerable without an identity (the dev fallback supplies one
// while Access is unprovisioned). Catalogue writes add requireAdmin — the
// shared inventory is curated, not crowd-edited. Rate limiting guards the
// mutations — each drives an outbox row and, downstream, an R2 write. See
// src/auth.ts and src/ratelimit.ts.
app.post("/whiskeys", requireAuth, requireAdmin, rateLimit, async (c) => {
  const body = await parseBody(c);
  const invalid = body === undefined ? "body must be valid JSON" : invalidWhiskeyBody(body, true);
  if (invalid !== null) return c.json({ detail: invalid }, 422);
  const whiskey = await createWhiskey(c.env, c.get("identity").sub, body as NewWhiskey, originOf(c.req.raw));
  // Poke the relay for immediate drain; its alarm is the at-least-once backstop.
  c.executionCtx.waitUntil(
    c.env.OUTBOX_RELAY.get(c.env.OUTBOX_RELAY.idFromName("relay")).poke(),
  );
  return c.json(whiskey, 201);
});

app.get("/whiskeys", requireAuth, async (c) => {
  // The contract defines exactly four query params — an unknown one is a
  // caller error, not something to silently ignore (Schemathesis probes this).
  // Raw searchParams, not c.req.query(): Hono drops empty-named params.
  const KNOWN = ["q", "region", "type", "limit"];
  const unknownParam = [...new URL(c.req.url).searchParams.keys()].find((k) => !KNOWN.includes(k));
  if (unknownParam !== undefined) {
    return c.json({ detail: `unknown query parameter: ${JSON.stringify(unknownParam)}` }, 422);
  }
  const rawLimit = c.req.query("limit");
  let limit = 100;
  if (rawLimit !== undefined) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      // 422 to match the contract, not a generic 400.
      return c.json({ detail: "limit must be an integer between 1 and 100" }, 422);
    }
  }
  const whiskeys = await listWhiskeys(c.env, {
    q: c.req.query("q"),
    region: c.req.query("region"),
    type: c.req.query("type"),
    limit,
  });
  return c.json(whiskeys);
});

app.get("/whiskeys/:id", requireAuth, async (c) => {
  const whiskey = await getWhiskey(c.env, c.req.param("id")!);
  if (whiskey === null) return c.json({ detail: "not found" }, 404);
  return c.json(whiskey);
});

app.patch("/whiskeys/:id", requireAuth, requireAdmin, rateLimit, async (c) => {
  const body = await parseBody(c);
  const invalid = body === undefined ? "body must be valid JSON" : invalidWhiskeyBody(body, false);
  if (invalid !== null) return c.json({ detail: invalid }, 422);
  const whiskey = await updateWhiskey(c.env, c.get("identity").sub, c.req.param("id")!, body as WhiskeyPatch, originOf(c.req.raw));
  if (whiskey === null) return c.json({ detail: "not found" }, 404);
  c.executionCtx.waitUntil(
    c.env.OUTBOX_RELAY.get(c.env.OUTBOX_RELAY.idFromName("relay")).poke(),
  );
  return c.json(whiskey);
});

app.delete("/whiskeys/:id", requireAuth, requireAdmin, rateLimit, async (c) => {
  const deleted = await deleteWhiskey(c.env, c.get("identity").sub, c.req.param("id")!, originOf(c.req.raw));
  if (!deleted) return c.json({ detail: "not found" }, 404);
  c.executionCtx.waitUntil(
    c.env.OUTBOX_RELAY.get(c.env.OUTBOX_RELAY.idFromName("relay")).poke(),
  );
  return c.body(null, 204);
});

app.get("/whiskeys/:id/reviews", requireAuth, async (c) => {
  const reviews = await listWhiskeyReviews(c.env, c.req.param("id")!);
  if (reviews === null) return c.json({ detail: "not found" }, 404);
  return c.json(reviews);
});

app.put("/whiskeys/:id/review", requireAuth, rateLimit, async (c) => {
  const body = await parseBody(c);
  const invalid = body === undefined ? "body must be valid JSON" : invalidReviewBody(body);
  if (invalid !== null) return c.json({ detail: invalid }, 422);
  const result = await upsertReview(c.env, c.get("identity").sub, c.req.param("id")!, body as ReviewPut, originOf(c.req.raw));
  if (result === null) return c.json({ detail: "not found" }, 404);
  c.executionCtx.waitUntil(
    c.env.OUTBOX_RELAY.get(c.env.OUTBOX_RELAY.idFromName("relay")).poke(),
  );
  return c.json(result.review, result.created ? 201 : 200);
});

app.delete("/whiskeys/:id/review", requireAuth, rateLimit, async (c) => {
  const deleted = await deleteMyReview(c.env, c.get("identity").sub, c.req.param("id")!, originOf(c.req.raw));
  if (!deleted) return c.json({ detail: "not found" }, 404);
  c.executionCtx.waitUntil(
    c.env.OUTBOX_RELAY.get(c.env.OUTBOX_RELAY.idFromName("relay")).poke(),
  );
  return c.body(null, 204);
});

app.get("/reviews", requireAuth, async (c) => {
  return c.json(await listMyReviews(c.env, c.get("identity").sub));
});

app.get("/me", requireAuth, (c) => {
  const identity = c.get("identity");
  return c.json({
    sub: identity.sub,
    email: identity.email,
    is_admin: isAdmin(identity.email, c.env.ADMIN_EMAILS),
  });
});

app.get("/events/stream", requireAuth, (c) => {
  // One global StreamDO: the catalogue and its reviews are shared reads, so
  // the live feed is deliberately one firehose — the mirror image of the
  // source pattern's per-user isolation, forced by the domain's ownership
  // model rather than a shortcut.
  const stub = c.env.STREAM.get(c.env.STREAM.idFromName("all"));
  return stub.fetch(c.req.raw);
});

app.get("/openapi.json", (c) => c.json(openapiDoc));
app.get("/docs", (c) => c.html(DOCS_HTML));

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

/** Match a concrete request path against a spec path, treating {param}
 * segments as single-segment wildcards — an unspec'd method on /whiskeys/abc
 * must find /whiskeys/{id}, which a literal lookup can't. */
function specPathFor(path: string): Record<string, unknown> | undefined {
  if (openapiDoc.paths[path] !== undefined) return openapiDoc.paths[path];
  for (const [specPath, item] of Object.entries(openapiDoc.paths)) {
    if (!specPath.includes("{")) continue;
    const pattern = new RegExp(
      `^${specPath.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+")}$`,
    );
    if (pattern.test(path)) return item;
  }
  return undefined;
}

// Contract-driven 405: a request to a path the spec knows, with a method it
// doesn't, is method-not-allowed rather than not-found.
app.notFound((c) => {
  const item = specPathFor(new URL(c.req.url).pathname);
  if (item !== undefined) {
    const allowed = Object.keys(item)
      .filter((m) => HTTP_METHODS.includes(m))
      .map((m) => m.toUpperCase());
    if (!allowed.includes(c.req.method)) {
      return c.json({ detail: "method not allowed" }, 405, { Allow: allowed.join(", ") });
    }
  }
  return c.json({ detail: "not found" }, 404);
});
