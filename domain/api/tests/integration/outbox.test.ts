/** Integration: mutation → domain row + outbox row → relay publishes → row marked.
 *
 * Proves the transactional-outbox path against real (local) D1 and the relay
 * Durable Object, across a multi-type outbox (catalogue create + review
 * create + review delete + catalogue delete in one drain). The test drives
 * the relay explicitly (the deployed smoke covers the waitUntil poke wiring);
 * the alarm test covers the backstop and pruning.
 */
import { env, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function count(sql: string): Promise<number> {
  const row = await env.OPERATIONAL_STORE.prepare(sql).first<{ n: number }>();
  return row?.n ?? 0;
}

function relayStub() {
  return env.OUTBOX_RELAY.get(env.OUTBOX_RELAY.idFromName("relay"));
}

async function createWhiskey(name: string): Promise<{ id: string }> {
  const resp = await SELF.fetch("http://api/whiskeys", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, distillery: "test stills", type: "single malt" }),
  });
  expect(resp.status).toBe(201);
  return (await resp.json()) as { id: string };
}

describe("transactional outbox", () => {
  it("mutations write domain and outbox rows atomically, and the relay drains all types", async () => {
    const whiskey = await createWhiskey("outbox roundtrip");
    await SELF.fetch(`http://api/whiskeys/${whiskey.id}/review`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rating: 4, notes: "smoky" }),
    });
    await SELF.fetch(`http://api/whiskeys/${whiskey.id}/review`, { method: "DELETE" });
    await SELF.fetch(`http://api/whiskeys/${whiskey.id}`, { method: "DELETE" });

    expect(await count("SELECT count(*) AS n FROM whiskeys")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM reviews")).toBe(0);
    const { results } = await env.OPERATIONAL_STORE
      .prepare("SELECT subject FROM outbox ORDER BY rowid")
      .all<{ subject: string }>();
    expect(results.map((r) => r.subject)).toEqual([
      "whiskey.created",
      "review.created",
      "review.deleted",
      "whiskey.deleted",
    ]);

    await relayStub().poke();

    const unpublished = await count(
      "SELECT count(*) AS n FROM outbox WHERE published_at IS NULL",
    );
    const published = await count(
      "SELECT count(*) AS n FROM outbox WHERE published_at IS NOT NULL",
    );
    expect(unpublished).toBe(0);
    expect(published).toBe(4);
  });

  it("the alarm backstop prunes published rows past retention", async () => {
    const old = new Date(Date.now() - 7_200_000).toISOString();
    await env.OPERATIONAL_STORE
      .prepare(
        "INSERT INTO outbox (id, subject, payload, created_at, published_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(crypto.randomUUID(), "whiskey.created", "{}", old, old)
      .run();

    const stub = relayStub();
    await stub.poke(); // arms the alarm (nothing unpublished to drain)
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    expect(await count("SELECT count(*) AS n FROM outbox")).toBe(0);
  });
});
