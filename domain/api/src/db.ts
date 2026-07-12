/** Operational store (D1) for the whiskey domain.
 *
 * The API's durable state and its transactional outbox live here. Writing the
 * mutation and the outbox row in one atomic batch is what lets the relay ship
 * events without a dual-write to the queue inside the request.
 *
 * Two ownership models share the store. The whiskey catalogue is shared state:
 * reads are unscoped (that is the discovery surface), writes are admin-only —
 * enforced above this module by requireAdmin, since role is about who may
 * call, not which rows exist. Reviews are per-user: every write takes the
 * owning user (the Access `sub` claim) and scopes its SQL
 * WHERE whiskey_id = ? AND user_id = ? — this module is the one seam where
 * identity becomes row ownership, which is what the ownership test locks down.
 */
import type { components } from "../types/api";
import type { Env } from "./env";
import { buildWhiskeyEvent, type Origin, type WhiskeyEventType } from "./event";

export type Whiskey = components["schemas"]["Whiskey"];
export type Review = components["schemas"]["Review"];
type NewWhiskey = components["schemas"]["NewWhiskey"];
type WhiskeyPatch = components["schemas"]["WhiskeyPatch"];
type ReviewPut = components["schemas"]["ReviewPut"];

interface WhiskeyRow {
  id: string;
  name: string;
  distillery: string;
  region: string | null;
  type: string;
  abv: number | null;
  age_years: number | null;
  description: string | null;
  created_at: string;
  updated_at: string;
  avg_rating: number | null;
  review_count: number;
}

interface ReviewRow {
  id: string;
  whiskey_id: string;
  user_id: string;
  rating: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function toWhiskey(row: WhiskeyRow): Whiskey {
  return {
    id: row.id,
    name: row.name,
    distillery: row.distillery,
    region: row.region,
    type: row.type,
    abv: row.abv,
    age_years: row.age_years,
    description: row.description,
    avg_rating: row.avg_rating,
    review_count: row.review_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toReview(row: ReviewRow): Review {
  return {
    id: row.id,
    whiskey_id: row.whiskey_id,
    user_id: row.user_id,
    rating: row.rating,
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// One row per whiskey with its live rating aggregate — ROUND keeps the mean
// presentable, COUNT(r.id) reads 0 (not null) for an unreviewed whiskey.
const WHISKEY_SELECT = `
  SELECT w.id, w.name, w.distillery, w.region, w.type, w.abv, w.age_years,
         w.description, w.created_at, w.updated_at,
         ROUND(AVG(r.rating), 2) AS avg_rating, COUNT(r.id) AS review_count
  FROM whiskeys w LEFT JOIN reviews r ON r.whiskey_id = w.id`;

interface EventFields {
  whiskeyId: string;
  name: string;
  userId: string;
  reviewId?: string;
  rating?: number;
  notes?: string | null;
}

function outboxInsert(
  env: Env,
  type: WhiskeyEventType,
  fields: EventFields,
  ts: string,
  origin: Origin,
): D1PreparedStatement {
  const event = buildWhiskeyEvent(type, {
    whiskey_id: fields.whiskeyId,
    name: fields.name,
    review_id: fields.reviewId ?? null,
    user_id: fields.userId,
    rating: fields.rating ?? null,
    notes: fields.notes ?? null,
    timestamp: ts,
    channel: origin.channel,
    is_test: origin.is_test,
  });
  return env.OPERATIONAL_STORE
    .prepare("INSERT INTO outbox (id, subject, payload, created_at) VALUES (?, ?, ?, ?)")
    .bind(crypto.randomUUID(), event.type, JSON.stringify(event), ts);
}

/** Insert the whiskey and its whiskey.created outbox event in one atomic D1
 * batch. `userId` is the acting admin — requireAdmin has already vetted them.
 *
 * D1 batch statements cannot read each other's results, so the app clock
 * supplies the single timestamp that the catalogue row, the outbox row and
 * the event all share. */
export async function createWhiskey(
  env: Env,
  userId: string,
  fields: NewWhiskey,
  origin: Origin,
): Promise<Whiskey> {
  const ts = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.OPERATIONAL_STORE.batch([
    env.OPERATIONAL_STORE
      .prepare(
        "INSERT INTO whiskeys (id, name, distillery, region, type, abv, age_years, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        id,
        fields.name,
        fields.distillery,
        fields.region ?? null,
        fields.type,
        fields.abv ?? null,
        fields.age_years ?? null,
        fields.description ?? null,
        ts,
        ts,
      ),
    outboxInsert(env, "whiskey.created", { whiskeyId: id, name: fields.name, userId }, ts, origin),
  ]);
  return {
    id,
    name: fields.name,
    distillery: fields.distillery,
    region: fields.region ?? null,
    type: fields.type,
    abv: fields.abv ?? null,
    age_years: fields.age_years ?? null,
    description: fields.description ?? null,
    avg_rating: null,
    review_count: 0,
    created_at: ts,
    updated_at: ts,
  };
}

export async function listWhiskeys(
  env: Env,
  opts: { q?: string; region?: string; type?: string; limit: number },
): Promise<Whiskey[]> {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (opts.q !== undefined) {
    // instr, not LIKE: a literal substring match needs no wildcard escaping
    // and no pattern compilation (SQLite rejects complex multi-byte LIKE
    // patterns as "too complex" — Schemathesis's unicode fuzzing finds that).
    // lower() folds ASCII only, the same case-insensitivity LIKE gives.
    where.push("(instr(lower(w.name), lower(?)) > 0 OR instr(lower(w.distillery), lower(?)) > 0)");
    binds.push(opts.q, opts.q);
  }
  if (opts.region !== undefined) {
    where.push("w.region = ?");
    binds.push(opts.region);
  }
  if (opts.type !== undefined) {
    where.push("w.type = ?");
    binds.push(opts.type);
  }
  binds.push(opts.limit);
  const filter = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
  const { results } = await env.OPERATIONAL_STORE
    .prepare(
      // w.rowid tie-breaks same-millisecond inserts into stable insertion order.
      `${WHISKEY_SELECT}${filter} GROUP BY w.id ORDER BY w.created_at DESC, w.rowid DESC LIMIT ?`,
    )
    .bind(...binds)
    .all<WhiskeyRow>();
  return results.map(toWhiskey);
}

export async function getWhiskey(env: Env, id: string): Promise<Whiskey | null> {
  const row = await env.OPERATIONAL_STORE
    .prepare(`${WHISKEY_SELECT} WHERE w.id = ? GROUP BY w.id`)
    .bind(id)
    .first<WhiskeyRow>();
  return row ? toWhiskey(row) : null;
}

/** Apply a partial catalogue update and enqueue whiskey.updated. Returns null
 * when the whiskey doesn't exist. The rating aggregates are untouched — a
 * catalogue edit is not a review. */
export async function updateWhiskey(
  env: Env,
  userId: string,
  id: string,
  patch: WhiskeyPatch,
  origin: Origin,
): Promise<Whiskey | null> {
  const existing = await getWhiskey(env, id);
  if (existing === null) return null;

  const ts = new Date().toISOString();
  const updated: Whiskey = {
    ...existing,
    name: patch.name ?? existing.name,
    distillery: patch.distillery ?? existing.distillery,
    region: patch.region ?? existing.region,
    type: patch.type ?? existing.type,
    abv: patch.abv ?? existing.abv,
    age_years: patch.age_years ?? existing.age_years,
    description: patch.description ?? existing.description,
    updated_at: ts,
  };
  await env.OPERATIONAL_STORE.batch([
    env.OPERATIONAL_STORE
      .prepare(
        "UPDATE whiskeys SET name = ?, distillery = ?, region = ?, type = ?, abv = ?, age_years = ?, description = ?, updated_at = ? WHERE id = ?",
      )
      .bind(
        updated.name,
        updated.distillery,
        updated.region,
        updated.type,
        updated.abv,
        updated.age_years,
        updated.description,
        ts,
        id,
      ),
    outboxInsert(env, "whiskey.updated", { whiskeyId: id, name: updated.name, userId }, ts, origin),
  ]);
  return updated;
}

/** Delete the whiskey, cascade its reviews, and enqueue whiskey.deleted (a
 * snapshot of the pre-delete state) — one atomic batch. Returns false when
 * the whiskey doesn't exist. */
export async function deleteWhiskey(
  env: Env,
  userId: string,
  id: string,
  origin: Origin,
): Promise<boolean> {
  const existing = await getWhiskey(env, id);
  if (existing === null) return false;

  const ts = new Date().toISOString();
  await env.OPERATIONAL_STORE.batch([
    env.OPERATIONAL_STORE.prepare("DELETE FROM reviews WHERE whiskey_id = ?").bind(id),
    env.OPERATIONAL_STORE.prepare("DELETE FROM whiskeys WHERE id = ?").bind(id),
    outboxInsert(env, "whiskey.deleted", { whiskeyId: id, name: existing.name, userId }, ts, origin),
  ]);
  return true;
}

/** Every review of a whiskey, newest first — shared reads, so no user scope.
 * Returns null when the whiskey doesn't exist (the route's 404). */
export async function listWhiskeyReviews(env: Env, whiskeyId: string): Promise<Review[] | null> {
  const whiskey = await env.OPERATIONAL_STORE
    .prepare("SELECT id FROM whiskeys WHERE id = ?")
    .bind(whiskeyId)
    .first<{ id: string }>();
  if (whiskey === null) return null;
  const { results } = await env.OPERATIONAL_STORE
    .prepare(
      "SELECT id, whiskey_id, user_id, rating, notes, created_at, updated_at FROM reviews WHERE whiskey_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .bind(whiskeyId)
    .all<ReviewRow>();
  return results.map(toReview);
}

/** Create or replace the calling user's review — the UNIQUE (whiskey_id,
 * user_id) upsert that keeps one review per user per whiskey. A create
 * enqueues review.created, a replace review.updated (created_at survives).
 * Returns null when the whiskey doesn't exist. */
export async function upsertReview(
  env: Env,
  userId: string,
  whiskeyId: string,
  body: ReviewPut,
  origin: Origin,
): Promise<{ review: Review; created: boolean } | null> {
  const whiskey = await env.OPERATIONAL_STORE
    .prepare("SELECT id, name FROM whiskeys WHERE id = ?")
    .bind(whiskeyId)
    .first<{ id: string; name: string }>();
  if (whiskey === null) return null;

  const existing = await env.OPERATIONAL_STORE
    .prepare(
      "SELECT id, whiskey_id, user_id, rating, notes, created_at, updated_at FROM reviews WHERE whiskey_id = ? AND user_id = ?",
    )
    .bind(whiskeyId, userId)
    .first<ReviewRow>();

  const ts = new Date().toISOString();
  const notes = body.notes ?? null;
  const row: ReviewRow = {
    id: existing?.id ?? crypto.randomUUID(),
    whiskey_id: whiskeyId,
    user_id: userId,
    rating: body.rating,
    notes,
    created_at: existing?.created_at ?? ts,
    updated_at: ts,
  };
  const eventFields = {
    whiskeyId,
    name: whiskey.name,
    userId,
    reviewId: row.id,
    rating: row.rating,
    notes: row.notes,
  };
  if (existing === null) {
    await env.OPERATIONAL_STORE.batch([
      env.OPERATIONAL_STORE
        .prepare(
          "INSERT INTO reviews (id, whiskey_id, user_id, rating, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(row.id, whiskeyId, userId, row.rating, row.notes, ts, ts),
      outboxInsert(env, "review.created", eventFields, ts, origin),
    ]);
    return { review: toReview(row), created: true };
  }
  await env.OPERATIONAL_STORE.batch([
    env.OPERATIONAL_STORE
      .prepare("UPDATE reviews SET rating = ?, notes = ?, updated_at = ? WHERE whiskey_id = ? AND user_id = ?")
      .bind(row.rating, row.notes, ts, whiskeyId, userId),
    outboxInsert(env, "review.updated", eventFields, ts, origin),
  ]);
  return { review: toReview(row), created: false };
}

/** Delete the calling user's review of a whiskey and enqueue review.deleted
 * (snapshot of the pre-delete state). The scope WHERE whiskey_id = ? AND
 * user_id = ? is the ownership seam — no other user's review is addressable.
 * Returns false when the whiskey or the caller's review doesn't exist. */
export async function deleteMyReview(
  env: Env,
  userId: string,
  whiskeyId: string,
  origin: Origin,
): Promise<boolean> {
  const whiskey = await env.OPERATIONAL_STORE
    .prepare("SELECT id, name FROM whiskeys WHERE id = ?")
    .bind(whiskeyId)
    .first<{ id: string; name: string }>();
  if (whiskey === null) return false;

  const existing = await env.OPERATIONAL_STORE
    .prepare(
      "SELECT id, whiskey_id, user_id, rating, notes, created_at, updated_at FROM reviews WHERE whiskey_id = ? AND user_id = ?",
    )
    .bind(whiskeyId, userId)
    .first<ReviewRow>();
  if (existing === null) return false;

  const ts = new Date().toISOString();
  await env.OPERATIONAL_STORE.batch([
    env.OPERATIONAL_STORE
      .prepare("DELETE FROM reviews WHERE whiskey_id = ? AND user_id = ?")
      .bind(whiskeyId, userId),
    outboxInsert(
      env,
      "review.deleted",
      {
        whiskeyId,
        name: whiskey.name,
        userId,
        reviewId: existing.id,
        rating: existing.rating,
        notes: existing.notes,
      },
      ts,
      origin,
    ),
  ]);
  return true;
}

/** The calling user's reviews, newest first — their tasting log. */
export async function listMyReviews(env: Env, userId: string): Promise<Review[]> {
  const { results } = await env.OPERATIONAL_STORE
    .prepare(
      "SELECT id, whiskey_id, user_id, rating, notes, created_at, updated_at FROM reviews WHERE user_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .bind(userId)
    .all<ReviewRow>();
  return results.map(toReview);
}
