export const SOURCE = "urn:outcome-app-pattern:whiskey-service";

export type WhiskeyEventType =
  | "whiskey.created"
  | "whiskey.updated"
  | "whiskey.deleted"
  | "review.created"
  | "review.updated"
  | "review.deleted";

/** The experiences a mutation can originate from. Callers self-declare via the
 * X-Channel header; anything else records as "api" (direct callers). */
export const CHANNELS = ["web", "mobile", "agent", "api"] as const;
export type Channel = (typeof CHANNELS)[number];

/** Where a mutation came from and whether it was declared test traffic —
 * analytics dimensions, resolved per request at the route layer. */
export interface Origin {
  channel: Channel;
  is_test: boolean;
}

/** Snapshot at mutation time. `name` and `notes` ride the transport for live
 * UI delivery; the data-product consumer strips both before the analytical
 * layer. `review_id`/`rating`/`notes` are null on whiskey.* events; `user_id`
 * is the acting user either way — the reviewer on review.* events, the admin
 * on whiskey.* events. `channel`/`is_test` record where the mutation happened
 * and whether it was test traffic — the analytical dimensions both data
 * products keep. */
export interface WhiskeySnapshot {
  whiskey_id: string;
  name: string;
  review_id: string | null;
  user_id: string;
  rating: number | null;
  notes: string | null;
  timestamp: string;
  channel: Channel;
  is_test: boolean;
}

export interface WhiskeyEvent {
  id: string;
  source: typeof SOURCE;
  specversion: "1.0";
  type: WhiskeyEventType;
  time: string;
  data: WhiskeySnapshot;
}

/** Structured CloudEvent for the outbox / events queue. Kept as a plain object
 * so we depend on nothing fragile to serialise it. */
export function buildWhiskeyEvent(type: WhiskeyEventType, snapshot: WhiskeySnapshot): WhiskeyEvent {
  return {
    id: crypto.randomUUID(),
    source: SOURCE,
    specversion: "1.0",
    type,
    time: snapshot.timestamp,
    data: snapshot,
  };
}
