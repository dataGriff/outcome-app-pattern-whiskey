/** The role model: catalogue writes are admin-only. isAdmin is the one pure
 * predicate; the 403 enforcement is probed through the real app with the
 * ADMIN_EMAILS var overridden per request (Access stays unprovisioned, so the
 * caller is the fixed dev identity — the override decides whether that
 * identity is an admin). Reads and review writes must NOT be admin-gated. */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isAdmin } from "../../src/auth";
import { app } from "../../src/routes";
import type { Env } from "../../src/env";

async function request(path: string, method: string, adminEmails: string | undefined, body?: unknown): Promise<Response> {
  return await app.request(
    path,
    {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    { ...env, ADMIN_EMAILS: adminEmails } as Env,
  );
}

describe("isAdmin", () => {
  it("matches emails on the comma-separated allowlist, case-insensitively", () => {
    expect(isAdmin("dev@localhost", "dev@localhost")).toBe(true);
    expect(isAdmin("dev@localhost", "DEV@LOCALHOST")).toBe(true);
    expect(isAdmin("Griff@Example.com", "a@b.c, griff@example.com")).toBe(true);
    expect(isAdmin("dev@localhost", "a@b.c,x@y.z")).toBe(false);
  });

  it("treats an unset or empty allowlist as no admins", () => {
    expect(isAdmin("dev@localhost", undefined)).toBe(false);
    expect(isAdmin("dev@localhost", "")).toBe(false);
    expect(isAdmin("dev@localhost", " , ")).toBe(false);
  });

  it("never matches on substrings", () => {
    expect(isAdmin("ev@localhost", "dev@localhost")).toBe(false);
    expect(isAdmin("dev@localhost", "dev@localhost.evil.com")).toBe(false);
  });
});

describe("admin enforcement on catalogue writes", () => {
  const newWhiskey = { name: "dram", distillery: "still", type: "blend" };

  it("403s POST /whiskeys for a non-admin, before validation spends anything", async () => {
    const resp = await request("/whiskeys", "POST", "someone-else@example.com", newWhiskey);
    expect(resp.status).toBe(403);
    expect(await resp.json()).toEqual({ detail: "admin only" });
  });

  it("403s PATCH and DELETE on /whiskeys/{id} for a non-admin", async () => {
    const id = crypto.randomUUID();
    expect((await request(`/whiskeys/${id}`, "PATCH", undefined, { name: "x" })).status).toBe(403);
    expect((await request(`/whiskeys/${id}`, "DELETE", undefined)).status).toBe(403);
  });

  it("does not admin-gate reads or review writes", async () => {
    // Non-admin identity throughout: browsing, looking up, reviewing must work.
    expect((await request("/whiskeys", "GET", undefined)).status).toBe(200);
    expect((await request("/reviews", "GET", undefined)).status).toBe(200);
    // A review PUT against an unknown whiskey reaches the domain logic (404),
    // not the admin gate (403).
    expect((await request(`/whiskeys/${crypto.randomUUID()}/review`, "PUT", undefined, { rating: 4 })).status).toBe(404);
  });

  it("GET /me reflects the allowlist decision", async () => {
    const admin = (await (await request("/me", "GET", "dev@localhost")).json()) as { is_admin: boolean };
    expect(admin.is_admin).toBe(true);
    const notAdmin = (await (await request("/me", "GET", "other@example.com")).json()) as { is_admin: boolean };
    expect(notAdmin.is_admin).toBe(false);
  });
});
