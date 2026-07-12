import { DEV_IDENTITY, type AccessIdentity, verifyAccessJwt } from "@whiskey/access-jwt";
import type { Context, Next } from "hono";
import type { Env } from "./env";

type Ctx = Context<{ Bindings: Env; Variables: { identity: AccessIdentity } }>;

/** Requires a Cloudflare Access identity on every whiskey endpoint. Access is
 * the identity provider; this only validates the JWT it issued — against
 * Access's public JWKS, in-process, because callers reach us over a service
 * binding that bypasses the edge, so the edge can't have checked it.
 *
 * Reviews are per-user data, so there is no pass-through: with Access
 * enabled, a missing or invalid token is always 401 — first-party channels
 * must forward the caller's JWT over their service binding.
 *
 * Config-gated like rateLimit/Turnstile: with ACCESS_AUD unset the verifier
 * returns `disabled` and every request acts as the fixed DEV_IDENTITY, so the
 * hermetic gates and local dev need no tokens and still exercise the per-user
 * paths. Set ACCESS_TEAM_DOMAIN + ACCESS_AUD to enforce. */
export async function requireAuth(c: Ctx, next: Next): Promise<Response | void> {
  const result = await verifyAccessJwt(c.req.raw, {
    teamDomain: c.env.ACCESS_TEAM_DOMAIN,
    aud: c.env.ACCESS_AUD,
  });
  if (result.status === "unauthorized") {
    return c.json({ detail: "unauthorized" }, 401);
  }
  c.set("identity", result.status === "ok" ? result.identity : DEV_IDENTITY);
  await next();
}

/** The role model, as one pure predicate: an admin is an identity whose email
 * is on the ADMIN_EMAILS allowlist (comma-separated, case-insensitive).
 * Deliberately a config list, not a second Access application: the allowlist
 * changes with a var update, the enforcement point stays one middleware, and
 * the dev identity's email is the local default so catalogue writes work with
 * Access unprovisioned. */
export function isAdmin(email: string, adminEmails: string | undefined): boolean {
  if (!adminEmails) return false;
  const needle = email.trim().toLowerCase();
  return adminEmails
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0)
    .includes(needle);
}

/** Guards the catalogue writes (POST/PATCH/DELETE on whiskeys). Runs after
 * requireAuth (which resolved the identity) and before rateLimit, so a
 * non-admin spends no rate budget. Authorisation, not authentication: the
 * caller is known, they just aren't allowed to curate the shared catalogue. */
export async function requireAdmin(c: Ctx, next: Next): Promise<Response | void> {
  if (!isAdmin(c.get("identity").email, c.env.ADMIN_EMAILS)) {
    return c.json({ detail: "admin only" }, 403);
  }
  await next();
}
