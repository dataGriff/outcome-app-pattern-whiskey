/** Review ownership at the db seam.
 *
 * HTTP-level cross-user tests aren't possible hermetically (a second identity
 * needs a real Access JWT and remote JWKS), but every review write maps
 * identity to data through exactly one seam — identity.sub → user_id in
 * src/db.ts, scoped WHERE whiskey_id = ? AND user_id = ? — so locking that
 * seam down for two users covers the property. Reads are deliberately shared
 * (that's the discovery surface); what must never cross users is the write.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deleteMyReview, deleteWhiskey, listMyReviews, listWhiskeyReviews, upsertReview } from "../../src/db";
import type { Origin } from "../../src/event";

const ORIGIN: Origin = { channel: "api", is_test: false };

async function createWhiskey(name: string): Promise<string> {
  const resp = await SELF.fetch("http://api/whiskeys", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, distillery: "seam stills", type: "single malt" }),
  });
  expect(resp.status).toBe(201);
  return ((await resp.json()) as { id: string }).id;
}

describe("review ownership", () => {
  it("two users' reviews of one whiskey are separate rows; each upsert replaces only its own", async () => {
    const whiskeyId = await createWhiskey("shared dram");
    await upsertReview(env, "alice", whiskeyId, { rating: 5, notes: "alice loves it" }, ORIGIN);
    await upsertReview(env, "bob", whiskeyId, { rating: 2, notes: "bob does not" }, ORIGIN);

    // Alice re-reviews: her row is replaced, bob's untouched.
    const result = await upsertReview(env, "alice", whiskeyId, { rating: 4 }, ORIGIN);
    expect(result?.created).toBe(false);

    const reviews = await listWhiskeyReviews(env, whiskeyId);
    expect(reviews).toHaveLength(2);
    const byUser = new Map(reviews!.map((r) => [r.user_id, r]));
    expect(byUser.get("alice")?.rating).toBe(4);
    expect(byUser.get("bob")?.rating).toBe(2);
    expect(byUser.get("bob")?.notes).toBe("bob does not");
  });

  it("deleting my review cannot remove another user's", async () => {
    const whiskeyId = await createWhiskey("contested dram");
    await upsertReview(env, "bob", whiskeyId, { rating: 3 }, ORIGIN);

    // Alice has no review here — her delete is a 404-shaped false, and bob's
    // review survives.
    expect(await deleteMyReview(env, "alice", whiskeyId, ORIGIN)).toBe(false);
    expect(await listWhiskeyReviews(env, whiskeyId)).toHaveLength(1);

    expect(await deleteMyReview(env, "bob", whiskeyId, ORIGIN)).toBe(true);
    expect(await listWhiskeyReviews(env, whiskeyId)).toHaveLength(0);
  });

  it("the tasting log never crosses users", async () => {
    const a = await createWhiskey("dram a");
    const b = await createWhiskey("dram b");
    await upsertReview(env, "alice", a, { rating: 5 }, ORIGIN);
    await upsertReview(env, "alice", b, { rating: 4 }, ORIGIN);
    await upsertReview(env, "bob", a, { rating: 1 }, ORIGIN);

    const alices = await listMyReviews(env, "alice");
    expect(alices.map((r) => r.whiskey_id).sort()).toEqual([a, b].sort());
    const bobs = await listMyReviews(env, "bob");
    expect(bobs).toHaveLength(1);
    expect(bobs[0].rating).toBe(1);
  });

  it("a catalogue delete cascades every user's reviews of that whiskey only", async () => {
    const doomed = await createWhiskey("doomed dram");
    const kept = await createWhiskey("kept dram");
    await upsertReview(env, "alice", doomed, { rating: 5 }, ORIGIN);
    await upsertReview(env, "bob", doomed, { rating: 2 }, ORIGIN);
    await upsertReview(env, "alice", kept, { rating: 3 }, ORIGIN);

    expect(await deleteWhiskey(env, "dev", doomed, ORIGIN)).toBe(true);

    expect(await listWhiskeyReviews(env, doomed)).toBeNull(); // whiskey gone
    expect(await listMyReviews(env, "alice")).toHaveLength(1); // kept dram survives
    expect(await listMyReviews(env, "bob")).toHaveLength(0);
  });
});
