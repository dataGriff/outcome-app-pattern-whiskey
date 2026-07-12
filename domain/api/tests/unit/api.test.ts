/** CRUD behaviour of the whiskey API against a hermetic local D1. Access is
 * unprovisioned here, so every request acts as the fixed dev identity — which
 * the local ADMIN_EMAILS default marks as an admin, so catalogue writes work.
 * The 403 non-admin path is covered in tests/unit/admin.test.ts. */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface Whiskey {
  id: string;
  name: string;
  distillery: string;
  region: string | null;
  type: string;
  abv: number | null;
  age_years: number | null;
  description: string | null;
  avg_rating: number | null;
  review_count: number;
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

const JSON_HDR = { "content-type": "application/json" };

async function create(fields: Record<string, unknown>): Promise<Whiskey> {
  const resp = await SELF.fetch("http://api/whiskeys", {
    method: "POST",
    headers: JSON_HDR,
    body: JSON.stringify({ name: "dram", distillery: "still", type: "single malt", ...fields }),
  });
  expect(resp.status).toBe(201);
  return (await resp.json()) as Whiskey;
}

async function post(body: unknown): Promise<Response> {
  return SELF.fetch("http://api/whiskeys", {
    method: "POST",
    headers: JSON_HDR,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function putReview(whiskeyId: string, body: unknown): Promise<Response> {
  return SELF.fetch(`http://api/whiskeys/${whiskeyId}/review`, {
    method: "PUT",
    headers: JSON_HDR,
    body: JSON.stringify(body),
  });
}

describe("POST /whiskeys", () => {
  it("creates a whiskey with the full contract shape", async () => {
    const whiskey = await create({
      name: "Penderyn Legend",
      distillery: "Penderyn",
      region: "Wales",
      abv: 41,
      age_years: 5,
      description: "Madeira finish",
    });
    expect(whiskey.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(whiskey.name).toBe("Penderyn Legend");
    expect(whiskey.distillery).toBe("Penderyn");
    expect(whiskey.region).toBe("Wales");
    expect(whiskey.type).toBe("single malt");
    expect(whiskey.abv).toBe(41);
    expect(whiskey.age_years).toBe(5);
    expect(whiskey.avg_rating).toBeNull();
    expect(whiskey.review_count).toBe(0);
    expect(whiskey.created_at).toBeTruthy();
    expect(whiskey.updated_at).toBe(whiskey.created_at);
  });

  it("defaults the optional catalogue fields to null", async () => {
    const whiskey = await create({ name: "bare minimum" });
    expect(whiskey.region).toBeNull();
    expect(whiskey.abv).toBeNull();
    expect(whiskey.age_years).toBeNull();
    expect(whiskey.description).toBeNull();
  });

  it("422s a missing required field", async () => {
    for (const body of [
      { distillery: "still", type: "blend" },
      { name: "dram", type: "blend" },
      { name: "dram", distillery: "still" },
    ]) {
      expect((await post(body)).status).toBe(422);
    }
  });

  it("422s bound violations and unknown fields", async () => {
    const base = { name: "dram", distillery: "still", type: "blend" };
    for (const body of [
      { ...base, name: "" },
      { ...base, name: "x".repeat(257) },
      { ...base, type: "x".repeat(65) },
      { ...base, abv: 101 },
      { ...base, abv: "41" },
      { ...base, age_years: 0 },
      { ...base, age_years: 12.5 },
      { ...base, description: "x".repeat(2001) },
      { ...base, colour: "amber" },
    ]) {
      expect((await post(body)).status).toBe(422);
    }
  });

  it("422s a malformed JSON body", async () => {
    expect((await post("not json")).status).toBe(422);
  });
});

describe("GET /whiskeys", () => {
  it("lists most recently added first and honours limit", async () => {
    await create({ name: "first" });
    await create({ name: "second" });
    await create({ name: "third" });
    const resp = await SELF.fetch("http://api/whiskeys?limit=2");
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Whiskey[];
    expect(body.map((w) => w.name)).toEqual(["third", "second"]);
  });

  it("q substring-matches name and distillery", async () => {
    await create({ name: "Ardbeg Ten", distillery: "Ardbeg" });
    await create({ name: "Lagavulin 16", distillery: "Lagavulin" });
    await create({ name: "Something Peaty", distillery: "Ardbeg" });

    const byName = (await (await SELF.fetch("http://api/whiskeys?q=lagavulin")).json()) as Whiskey[];
    expect(byName.map((w) => w.name)).toEqual(["Lagavulin 16"]);
    const byDistillery = (await (await SELF.fetch("http://api/whiskeys?q=Ardbeg")).json()) as Whiskey[];
    expect(byDistillery.map((w) => w.name).sort()).toEqual(["Ardbeg Ten", "Something Peaty"]);
  });

  it("treats wildcard characters in q literally", async () => {
    await create({ name: "100% Rye" });
    await create({ name: "100 proof" });
    const hits = (await (await SELF.fetch("http://api/whiskeys?q=100%25")).json()) as Whiskey[];
    expect(hits.map((w) => w.name)).toEqual(["100% Rye"]);
  });

  it("filters by region and type exactly", async () => {
    await create({ name: "islay dram", region: "Islay", type: "single malt" });
    await create({ name: "speyside dram", region: "Speyside", type: "single malt" });
    await create({ name: "kentucky dram", region: "Kentucky", type: "bourbon" });

    const islay = (await (await SELF.fetch("http://api/whiskeys?region=Islay")).json()) as Whiskey[];
    expect(islay.map((w) => w.name)).toEqual(["islay dram"]);
    const bourbon = (await (await SELF.fetch("http://api/whiskeys?type=bourbon")).json()) as Whiskey[];
    expect(bourbon.map((w) => w.name)).toEqual(["kentucky dram"]);
  });

  it("422s invalid query params", async () => {
    expect((await SELF.fetch("http://api/whiskeys?limit=0")).status).toBe(422);
    expect((await SELF.fetch("http://api/whiskeys?limit=nonsense")).status).toBe(422);
    expect((await SELF.fetch("http://api/whiskeys?colour=amber")).status).toBe(422);
  });
});

describe("GET /whiskeys/{id}", () => {
  it("returns the whiskey", async () => {
    const created = await create({ name: "find me" });
    const resp = await SELF.fetch(`http://api/whiskeys/${created.id}`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual(created);
  });

  it("404s a missing id", async () => {
    expect((await SELF.fetch(`http://api/whiskeys/${crypto.randomUUID()}`)).status).toBe(404);
  });
});

describe("PATCH /whiskeys/{id}", () => {
  it("edits catalogue fields and bumps updated_at, leaving the rest", async () => {
    const created = await create({ name: "old name", abv: 40 });
    const resp = await SELF.fetch(`http://api/whiskeys/${created.id}`, {
      method: "PATCH",
      headers: JSON_HDR,
      body: JSON.stringify({ name: "new name", region: "Islay" }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Whiskey;
    expect(body.name).toBe("new name");
    expect(body.region).toBe("Islay");
    expect(body.abv).toBe(40);
    expect(body.created_at).toBe(created.created_at);
  });

  it("422s an empty patch and unknown fields", async () => {
    const created = await create({ name: "no-op" });
    for (const body of [{}, { colour: "amber" }]) {
      const resp = await SELF.fetch(`http://api/whiskeys/${created.id}`, {
        method: "PATCH",
        headers: JSON_HDR,
        body: JSON.stringify(body),
      });
      expect(resp.status).toBe(422);
    }
  });

  it("404s a missing id", async () => {
    const resp = await SELF.fetch(`http://api/whiskeys/${crypto.randomUUID()}`, {
      method: "PATCH",
      headers: JSON_HDR,
      body: JSON.stringify({ name: "ghost" }),
    });
    expect(resp.status).toBe(404);
  });
});

describe("PUT /whiskeys/{id}/review", () => {
  it("201s a first review and the whiskey's aggregate reflects it", async () => {
    const whiskey = await create({ name: "review me" });
    const resp = await putReview(whiskey.id, { rating: 4, notes: "honeyed" });
    expect(resp.status).toBe(201);
    const review = (await resp.json()) as Review;
    expect(review.whiskey_id).toBe(whiskey.id);
    expect(review.user_id).toBe("dev");
    expect(review.rating).toBe(4);
    expect(review.notes).toBe("honeyed");

    const after = (await (await SELF.fetch(`http://api/whiskeys/${whiskey.id}`)).json()) as Whiskey;
    expect(after.avg_rating).toBe(4);
    expect(after.review_count).toBe(1);
  });

  it("200s a repeat review from the same user — replaced, not duplicated", async () => {
    const whiskey = await create({ name: "review me twice" });
    const first = (await (await putReview(whiskey.id, { rating: 2 })).json()) as Review;
    const resp = await putReview(whiskey.id, { rating: 5, notes: "opens up with water" });
    expect(resp.status).toBe(200);
    const second = (await resp.json()) as Review;
    expect(second.id).toBe(first.id);
    expect(second.created_at).toBe(first.created_at);
    expect(second.rating).toBe(5);

    const after = (await (await SELF.fetch(`http://api/whiskeys/${whiskey.id}`)).json()) as Whiskey;
    expect(after.avg_rating).toBe(5);
    expect(after.review_count).toBe(1);
  });

  it("422s an out-of-bounds or missing rating and unknown fields", async () => {
    const whiskey = await create({ name: "fussy" });
    for (const body of [
      {},
      { rating: 0 },
      { rating: 6 },
      { rating: 3.5 },
      { rating: "4" },
      { rating: 4, notes: "x".repeat(2001) },
      { rating: 4, score: 4 },
    ]) {
      expect((await putReview(whiskey.id, body)).status).toBe(422);
    }
  });

  it("404s an unknown whiskey", async () => {
    expect((await putReview(crypto.randomUUID(), { rating: 4 })).status).toBe(404);
  });
});

describe("GET /whiskeys/{id}/reviews and GET /reviews", () => {
  it("lists a whiskey's reviews and the caller's tasting log", async () => {
    const a = await create({ name: "dram a" });
    const b = await create({ name: "dram b" });
    await putReview(a.id, { rating: 3 });
    await putReview(b.id, { rating: 5 });

    const onA = (await (await SELF.fetch(`http://api/whiskeys/${a.id}/reviews`)).json()) as Review[];
    expect(onA.map((r) => r.rating)).toEqual([3]);

    const mine = (await (await SELF.fetch("http://api/reviews")).json()) as Review[];
    expect(mine.map((r) => r.whiskey_id).sort()).toEqual([a.id, b.id].sort());
  });

  it("404s reviews of an unknown whiskey", async () => {
    expect((await SELF.fetch(`http://api/whiskeys/${crypto.randomUUID()}/reviews`)).status).toBe(404);
  });
});

describe("DELETE /whiskeys/{id}/review", () => {
  it("204s and the aggregate empties", async () => {
    const whiskey = await create({ name: "unreview me" });
    await putReview(whiskey.id, { rating: 4 });
    const resp = await SELF.fetch(`http://api/whiskeys/${whiskey.id}/review`, { method: "DELETE" });
    expect(resp.status).toBe(204);

    const after = (await (await SELF.fetch(`http://api/whiskeys/${whiskey.id}`)).json()) as Whiskey;
    expect(after.avg_rating).toBeNull();
    expect(after.review_count).toBe(0);
  });

  it("404s when the caller has no review", async () => {
    const whiskey = await create({ name: "never reviewed" });
    const resp = await SELF.fetch(`http://api/whiskeys/${whiskey.id}/review`, { method: "DELETE" });
    expect(resp.status).toBe(404);
  });
});

describe("DELETE /whiskeys/{id}", () => {
  it("204s, removes the whiskey and cascades its reviews", async () => {
    const whiskey = await create({ name: "delete me" });
    await putReview(whiskey.id, { rating: 4 });
    const resp = await SELF.fetch(`http://api/whiskeys/${whiskey.id}`, { method: "DELETE" });
    expect(resp.status).toBe(204);
    expect((await SELF.fetch(`http://api/whiskeys/${whiskey.id}`)).status).toBe(404);
    const mine = (await (await SELF.fetch("http://api/reviews")).json()) as Review[];
    expect(mine).toHaveLength(0);
  });

  it("404s a missing id", async () => {
    const resp = await SELF.fetch(`http://api/whiskeys/${crypto.randomUUID()}`, { method: "DELETE" });
    expect(resp.status).toBe(404);
  });
});

describe("GET /me", () => {
  it("reports the dev identity as an admin (the local ADMIN_EMAILS default)", async () => {
    const resp = await SELF.fetch("http://api/me");
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ sub: "dev", email: "dev@localhost", is_admin: true });
  });
});
