/** Structural verification of both data products against their contracts —
 * the hermetic pre-deploy layer. The real `datacontract test` runs post-deploy
 * against R2's S3 API in CI (local R2 has no S3 endpoint).
 *
 * Also covers the system-of-record tiering: date-partitioned raw, per-day
 * curated Parquet, day-sealing with compaction, and the watermark that keeps
 * sealed days from ever being re-read — and the PII bar: the transported
 * whiskey name and review notes must never land in either product.
 */
import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  SELF,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { WhiskeyEvent } from "../../src/env";
import worker from "../../src/index";

interface ContractModel {
  fields: Record<string, { type: string; enum?: string[] }>;
}

function contractModel(yaml: string, model: string): ContractModel {
  const contract = parse(yaml) as { models: Record<string, ContractModel> };
  return contract.models[model];
}

const today = new Date().toISOString().slice(0, 10);

function event(
  type: string,
  timestamp: string,
  origin: { channel?: string; is_test?: boolean; rating?: number | null } = {},
): WhiskeyEvent {
  const isReview = type.startsWith("review.");
  return {
    id: crypto.randomUUID(),
    source: "urn:outcome-app-pattern:whiskey-service",
    specversion: "1.0",
    type,
    time: timestamp,
    data: {
      whiskey_id: crypto.randomUUID(),
      name: "SECRET whiskey name — must never land",
      review_id: isReview ? crypto.randomUUID() : null,
      user_id: "dev",
      rating: isReview ? (origin.rating ?? 4) : null,
      notes: isReview ? "SECRET tasting notes — must never land" : null,
      timestamp,
      channel: origin.channel ?? "api",
      is_test: origin.is_test ?? false,
    },
  };
}

async function deliver(events: WhiskeyEvent[]): Promise<void> {
  const batch = createMessageBatch<WhiskeyEvent>(
    "whiskey-events",
    events.map((e) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body: e })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  const result = await getQueueResult(batch, ctx);
  expect(result.ackAll).toBe(true);
}

async function keysUnder(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let listed = await env.OBJECT_STORAGE.list({ prefix });
  for (;;) {
    keys.push(...listed.objects.map((o) => o.key));
    if (!listed.truncated) break;
    listed = await env.OBJECT_STORAGE.list({ prefix, cursor: listed.cursor });
  }
  return keys.sort();
}

beforeEach(async () => {
  let listed = await env.OBJECT_STORAGE.list();
  for (;;) {
    if (listed.objects.length > 0) {
      await env.OBJECT_STORAGE.delete(listed.objects.map((o) => o.key));
    }
    if (!listed.truncated) break;
    listed = await env.OBJECT_STORAGE.list({ cursor: listed.cursor });
  }
});

describe("whiskey-operational product", () => {
  it("the consumer lands JSONL records in a dt= partition, matching the contract, name/notes stripped", async () => {
    await deliver([
      event("whiskey.created", "2026-07-08T10:00:00.000Z", { channel: "web" }),
      event("review.created", "2026-07-08T10:01:00.000Z", { channel: "web", rating: 5 }),
    ]);

    const keys = await keysUnder("whiskey-operational/");
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^whiskey-operational\/dt=2026-07-08\/.*\.jsonl$/);

    const body = await (await env.OBJECT_STORAGE.get(keys[0]))!.text();
    // The PII gate: transported user content never lands in the 10-year layer.
    expect(body).not.toContain("SECRET");
    const rows = body
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(2);

    const model = contractModel(env.OPERATIONAL_CONTRACT_YAML, "whiskey_operational");
    for (const row of rows) {
      // Envelope stripped: exactly the contract's fields, nothing more.
      expect(Object.keys(row).sort()).toEqual(Object.keys(model.fields).sort());
      expect(model.fields.event_type.enum).toContain(row.event_type);
      expect(row.user_id).toBe("dev");
      expect(Number.isNaN(Date.parse(row.timestamp as string))).toBe(false);
      expect(row.channel).toBe("web");
      expect(row.is_test).toBe(false);
    }
    // The rating dimension survives on review events and is null on catalogue ones.
    const catalogue = rows.find((r) => r.event_type === "whiskey.created");
    expect(catalogue?.rating).toBeNull();
    expect(catalogue?.review_id).toBeNull();
    const review = rows.find((r) => r.event_type === "review.created");
    expect(review?.rating).toBe(5);
    expect(review?.review_id).not.toBeNull();
  });

  it("events on different days split into separate partitions", async () => {
    await deliver([
      event("whiskey.created", "2026-07-07T23:59:00.000Z"),
      event("whiskey.created", "2026-07-08T00:01:00.000Z"),
    ]);
    expect(await keysUnder("whiskey-operational/dt=2026-07-07/")).toHaveLength(1);
    expect(await keysUnder("whiskey-operational/dt=2026-07-08/")).toHaveLength(1);
  });
});

describe("whiskey-performance product", () => {
  it("the summariser writes a per-day Parquet aggregate split by channel and traffic kind, with mean rating on review rows", async () => {
    await deliver([event("review.created", "2026-07-07T09:00:00.000Z", { channel: "web", rating: 3 })]);
    await deliver([event("review.created", "2026-07-07T10:00:00.000Z", { channel: "web", rating: 5 })]); // second fragment, same day
    await deliver([event("whiskey.created", "2026-07-07T11:00:00.000Z", { channel: "agent" })]);
    await deliver([event("review.updated", "2026-07-08T09:00:00.000Z", { is_test: true, rating: 2 })]);

    const run = await SELF.fetch("http://products/run/summarise", { method: "POST" });
    expect(run.status).toBe(200);
    expect(((await run.json()) as { rows: number }).rows).toBe(3);

    // Per-day silver Parquet, one file per day.
    expect(await env.OBJECT_STORAGE.head("whiskey-performance/dt=2026-07-07/part.parquet")).not.toBeNull();
    expect(await env.OBJECT_STORAGE.head("whiskey-performance/dt=2026-07-08/part.parquet")).not.toBeNull();

    const resp = await SELF.fetch("http://products/products/whiskey-performance");
    expect(resp.status).toBe(200);
    const rows = (await resp.json()) as Record<string, unknown>[];
    expect(rows).toHaveLength(3);

    const model = contractModel(env.PERFORMANCE_CONTRACT_YAML, "whiskey_performance");
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(Object.keys(model.fields).sort());
      expect(model.fields.event_type.enum).toContain(row.event_type);
      expect(model.fields.channel.enum).toContain(row.channel);
      expect(row.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isInteger(row.count)).toBe(true);
    }
    // Two web reviews on the 7th → one row, count 2, mean rating 4.
    const reviews7web = rows.find(
      (r) => r.date === "2026-07-07" && r.event_type === "review.created" && r.channel === "web",
    );
    expect(reviews7web?.count).toBe(2);
    expect(reviews7web?.avg_rating).toBe(4);
    expect(reviews7web?.is_test).toBe(false); // boolean survives the Parquet round-trip
    // Catalogue rows carry no rating dimension.
    const created7agent = rows.find(
      (r) => r.date === "2026-07-07" && r.event_type === "whiskey.created" && r.channel === "agent",
    );
    expect(created7agent?.count).toBe(1);
    expect(created7agent?.avg_rating).toBeNull();
    const updated8 = rows.find((r) => r.date === "2026-07-08");
    expect(updated8?.is_test).toBe(true);
    expect(updated8?.avg_rating).toBe(2);
  });

  it("sealing a closed day compacts its raw fragments to one file and sets the watermark", async () => {
    await deliver([event("whiskey.created", "2026-07-07T09:00:00.000Z")]);
    await deliver([event("whiskey.deleted", "2026-07-07T10:00:00.000Z")]);
    expect(await keysUnder("whiskey-operational/dt=2026-07-07/")).toHaveLength(2);

    await SELF.fetch("http://products/run/summarise", { method: "POST" });

    const raw = await keysUnder("whiskey-operational/dt=2026-07-07/");
    expect(raw).toEqual(["whiskey-operational/dt=2026-07-07/part-0000.jsonl"]);
    const compacted = await (await env.OBJECT_STORAGE.get(raw[0]))!.text();
    expect(compacted.split("\n").filter((l) => l.trim())).toHaveLength(2); // no data lost

    const watermark = await (await env.OBJECT_STORAGE.get("_state/summariser.json"))!.json();
    expect(watermark).toEqual({ sealedThrough: "2026-07-07" });
  });

  it("does not re-read a sealed day on the next run (incremental)", async () => {
    await deliver([event("whiskey.created", "2026-07-07T09:00:00.000Z")]);
    await SELF.fetch("http://products/run/summarise", { method: "POST" });
    expect(await env.OBJECT_STORAGE.head("whiskey-performance/dt=2026-07-07/part.parquet")).not.toBeNull();

    // Delete the sealed day's curated output, then run again: because the day is
    // at/under the watermark it is skipped, so the Parquet is NOT regenerated.
    await env.OBJECT_STORAGE.delete("whiskey-performance/dt=2026-07-07/part.parquet");
    const run = await SELF.fetch("http://products/run/summarise", { method: "POST" });
    expect(((await run.json()) as { rows: number }).rows).toBe(0);
    expect(await env.OBJECT_STORAGE.head("whiskey-performance/dt=2026-07-07/part.parquet")).toBeNull();
  });

  it("keeps today's partition open — recomputed, not compacted, not watermarked", async () => {
    await deliver([event("whiskey.created", `${today}T09:00:00.000Z`)]);
    await deliver([event("review.created", `${today}T10:00:00.000Z`)]);

    await SELF.fetch("http://products/run/summarise", { method: "POST" });

    expect(await env.OBJECT_STORAGE.head(`whiskey-performance/dt=${today}/part.parquet`)).not.toBeNull();
    // Two fragments remain uncompacted (day still open).
    expect(await keysUnder(`whiskey-operational/dt=${today}/`)).toHaveLength(2);
    // Nothing sealed.
    expect(await env.OBJECT_STORAGE.head("_state/summariser.json")).toBeNull();
  });
});

describe("products read surface", () => {
  it("serves the recent operational window, most recent first", async () => {
    await deliver([
      event("whiskey.created", `${today}T10:00:00.000Z`),
      event("review.created", `${today}T11:00:00.000Z`),
    ]);
    const resp = await SELF.fetch("http://products/products/whiskey-operational");
    const rows = (await resp.json()) as { event_type: string; timestamp: string }[];
    expect(rows.map((r) => r.event_type)).toEqual(["review.created", "whiskey.created"]);
  });

  it("serves an empty performance product before the first summarise", async () => {
    const resp = await SELF.fetch("http://products/products/whiskey-performance");
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual([]);
  });
});
