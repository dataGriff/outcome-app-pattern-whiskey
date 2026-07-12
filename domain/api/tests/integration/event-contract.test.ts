/** The published event payload must match the AsyncAPI contract.
 *
 * The outbox row's payload IS the message the relay publishes byte-for-byte,
 * so validating it against the contract schema preserves the source repo's
 * NATS-subscription guarantee without a subscribable broker. Every mutation is
 * exercised so all six event types stay conformant.
 */
import { Validator } from "@cfworker/json-schema";
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface WhiskeyEvent {
  type: string;
  source: string;
  data: {
    whiskey_id: string;
    name: string;
    review_id: string | null;
    user_id: string;
    rating: number | null;
    notes: string | null;
    timestamp: string;
    channel: string;
    is_test: boolean;
  };
}

function eventSchema(): Record<string, unknown> {
  const asyncapi = parse(env.ASYNCAPI_YAML) as {
    components: { messages: Record<string, { payload: Record<string, unknown> }> };
  };
  return asyncapi.components.messages.WhiskeyEvent.payload;
}

async function latestOutboxEvent(): Promise<WhiskeyEvent> {
  const row = await env.OPERATIONAL_STORE
    // rowid = insertion order — created_at can tie within a millisecond.
    .prepare("SELECT payload FROM outbox ORDER BY rowid DESC LIMIT 1")
    .first<{ payload: string }>();
  expect(row).not.toBeNull();
  const event = JSON.parse(row!.payload) as WhiskeyEvent;
  const result = new Validator(eventSchema() as never).validate(event);
  expect(result.valid, JSON.stringify(result.errors)).toBe(true);
  return event;
}

async function createWhiskey(
  name: string,
  headers: Record<string, string> = {},
): Promise<{ id: string }> {
  const resp = await SELF.fetch("http://api/whiskeys", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ name, distillery: "event stills", type: "single malt" }),
  });
  expect(resp.status).toBe(201);
  return (await resp.json()) as { id: string };
}

async function putReview(whiskeyId: string, body: unknown): Promise<Response> {
  return SELF.fetch(`http://api/whiskeys/${whiskeyId}/review`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("event contract", () => {
  it("catalogue create emits a conformant whiskey.created with the admin as actor", async () => {
    const whiskey = await createWhiskey("write the contract test");
    const event = await latestOutboxEvent();
    expect(event.type).toBe("whiskey.created");
    expect(event.source).toBe("urn:outcome-app-pattern:whiskey-service");
    expect(event.data.whiskey_id).toBe(whiskey.id);
    expect(event.data.name).toBe("write the contract test");
    expect(event.data.user_id).toBe("dev");
    expect(event.data.review_id).toBeNull();
    expect(event.data.rating).toBeNull();
    // No origin headers → a direct, real caller.
    expect(event.data.channel).toBe("api");
    expect(event.data.is_test).toBe(false);
  });

  it("records the declared channel and test flag on the event", async () => {
    await createWhiskey("from the web, as a test", { "x-channel": "web", "x-test": "true" });
    const event = await latestOutboxEvent();
    expect(event.data.channel).toBe("web");
    expect(event.data.is_test).toBe(true);
  });

  it("records an unrecognised channel as api (never rejects)", async () => {
    await createWhiskey("who are you", { "x-channel": "carrier-pigeon", "x-test": "banana" });
    const event = await latestOutboxEvent();
    expect(event.data.channel).toBe("api");
    expect(event.data.is_test).toBe(false);
  });

  it("catalogue edit emits a conformant whiskey.updated with the new name", async () => {
    const whiskey = await createWhiskey("rename me");
    await SELF.fetch(`http://api/whiskeys/${whiskey.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "renamed" }),
    });
    const event = await latestOutboxEvent();
    expect(event.type).toBe("whiskey.updated");
    expect(event.data.name).toBe("renamed");
  });

  it("a first review emits a conformant review.created carrying the rating", async () => {
    const whiskey = await createWhiskey("review me");
    const resp = await putReview(whiskey.id, { rating: 4, notes: "sherried" });
    expect(resp.status).toBe(201);
    const event = await latestOutboxEvent();
    expect(event.type).toBe("review.created");
    expect(event.data.whiskey_id).toBe(whiskey.id);
    expect(event.data.review_id).not.toBeNull();
    expect(event.data.rating).toBe(4);
    expect(event.data.notes).toBe("sherried");
    expect(event.data.user_id).toBe("dev");
  });

  it("a repeat review emits a conformant review.updated", async () => {
    const whiskey = await createWhiskey("re-review me");
    await putReview(whiskey.id, { rating: 2 });
    const resp = await putReview(whiskey.id, { rating: 5 });
    expect(resp.status).toBe(200);
    const event = await latestOutboxEvent();
    expect(event.type).toBe("review.updated");
    expect(event.data.rating).toBe(5);
  });

  it("review delete emits a conformant review.deleted with the pre-delete snapshot", async () => {
    const whiskey = await createWhiskey("unreview me");
    await putReview(whiskey.id, { rating: 3, notes: "fine" });
    const resp = await SELF.fetch(`http://api/whiskeys/${whiskey.id}/review`, { method: "DELETE" });
    expect(resp.status).toBe(204);
    const event = await latestOutboxEvent();
    expect(event.type).toBe("review.deleted");
    expect(event.data.rating).toBe(3);
    expect(event.data.notes).toBe("fine");
  });

  it("catalogue delete emits a conformant whiskey.deleted with the pre-delete snapshot", async () => {
    const whiskey = await createWhiskey("delete me");
    const resp = await SELF.fetch(`http://api/whiskeys/${whiskey.id}`, { method: "DELETE" });
    expect(resp.status).toBe(204);
    const event = await latestOutboxEvent();
    expect(event.type).toBe("whiskey.deleted");
    expect(event.data.whiskey_id).toBe(whiskey.id);
    expect(event.data.name).toBe("delete me");
  });
});
