/** Global SSE fan-out: the relay must deliver every event to the one shared
 * StreamDO ("all") — the catalogue and its reviews are shared reads, so every
 * connected client sees the same live activity, whoever caused it. Two
 * clients are connected, a mixed-actor outbox is drained, and both streams
 * must carry all the frames in order.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildWhiskeyEvent, type WhiskeyEvent } from "../../src/event";

interface Frame {
  type: string;
  data: { whiskey_id: string; user_id: string };
}

async function openStream(): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const stub = env.STREAM.get(env.STREAM.idFromName("all"));
  const resp = await stub.fetch("http://stream/");
  expect(resp.headers.get("content-type")).toBe("text/event-stream");
  return resp.body!.getReader();
}

/** Read SSE data frames until `n` arrive or the timeout elapses (returning
 * whatever arrived — the caller asserts, so a routing bug fails loudly). */
async function readFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  n: number,
  timeoutMs = 2_000,
): Promise<Frame[]> {
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (frames.length < n && Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), deadline - Date.now())),
    ]);
    if (chunk === null || chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let idx = buffer.indexOf("\n\n");
    while (idx !== -1) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (raw.startsWith("data: ")) frames.push(JSON.parse(raw.slice(6)) as Frame);
      idx = buffer.indexOf("\n\n");
    }
  }
  return frames;
}

async function seedOutbox(event: WhiskeyEvent): Promise<void> {
  await env.OPERATIONAL_STORE
    .prepare("INSERT INTO outbox (id, subject, payload, created_at) VALUES (?, ?, ?, ?)")
    .bind(crypto.randomUUID(), event.type, JSON.stringify(event), event.time)
    .run();
}

describe("global stream fan-out", () => {
  it("every connected client receives every event, whoever the actor was", async () => {
    const readerOne = await openStream();
    const readerTwo = await openStream();

    const ts = new Date().toISOString();
    const origin = { channel: "api", is_test: false } as const;
    const whiskeyId = crypto.randomUUID();
    const created = buildWhiskeyEvent("whiskey.created", {
      whiskey_id: whiskeyId,
      name: "a shared dram",
      review_id: null,
      user_id: "admin-alice",
      rating: null,
      notes: null,
      timestamp: ts,
      ...origin,
    });
    const reviewed = buildWhiskeyEvent("review.created", {
      whiskey_id: whiskeyId,
      name: "a shared dram",
      review_id: crypto.randomUUID(),
      user_id: "bob",
      rating: 5,
      notes: "superb",
      timestamp: ts,
      ...origin,
    });
    const reviewedAgain = buildWhiskeyEvent("review.created", {
      whiskey_id: whiskeyId,
      name: "a shared dram",
      review_id: crypto.randomUUID(),
      user_id: "carol",
      rating: 3,
      notes: null,
      timestamp: ts,
      ...origin,
    });
    await seedOutbox(created);
    await seedOutbox(reviewed);
    await seedOutbox(reviewedAgain);

    await env.OUTBOX_RELAY.get(env.OUTBOX_RELAY.idFromName("relay")).poke();

    for (const reader of [readerOne, readerTwo]) {
      const frames = await readFrames(reader, 3);
      expect(frames.map((f) => f.type)).toEqual([
        "whiskey.created",
        "review.created",
        "review.created",
      ]);
      expect(frames.map((f) => f.data.user_id)).toEqual(["admin-alice", "bob", "carol"]);
      // The firehose carries everyone's activity — that is the design: shared
      // reads mean there is nothing per-user to isolate here.
    }

    await readerOne.cancel();
    await readerTwo.cancel();
  });
});
