/** The streaming role: land whiskey events as the whiskey-operational data
 * product (append-only JSONL, transport envelope stripped) — the same mapping
 * the source repo's bento pipeline applied.
 *
 * The landed record is built by explicit field picks, so the whiskey name and
 * the review notes (user content, transport-only) can never leak into the
 * 10-year-retention product — the PII bar the data contract declares. The
 * rating stays: it's the one analytical measure the review carries.
 */
import type { Env, WhiskeyEvent } from "./env";

export const OPERATIONAL_PREFIX = "whiskey-operational/";

/** The bronze partition prefix for a given event day (Hive-style dt=YYYY-MM-DD). */
export function partitionPrefix(day: string): string {
  return `${OPERATIONAL_PREFIX}dt=${day}/`;
}

export async function consume(
  batch: MessageBatch<WhiskeyEvent>,
  env: Env,
  _ctx?: ExecutionContext,
): Promise<void> {
  // Group the batch by event day so each raw file lands wholly inside one dt=
  // partition (a batch almost always spans a single day; the rare midnight-
  // straddling batch simply splits into two files).
  const linesByDay = new Map<string, string[]>();
  for (const m of batch.messages) {
    const { whiskey_id, review_id, user_id, rating, timestamp, channel, is_test } = m.body.data;
    const day = timestamp.slice(0, 10);
    const lines = linesByDay.get(day) ?? linesByDay.set(day, []).get(day)!;
    lines.push(
      JSON.stringify({ event_type: m.body.type, whiskey_id, review_id, user_id, rating, timestamp, channel, is_test }),
    );
  }
  for (const [day, lines] of linesByDay) {
    const key = `${partitionPrefix(day)}${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jsonl`;
    await env.OBJECT_STORAGE.put(key, `${lines.join("\n")}\n`, {
      httpMetadata: { contentType: "application/json" },
    });
  }
  // Ack only after the puts: at-least-once, and the append-only product
  // tolerates the resulting duplicates (documented in the source repo too).
  batch.ackAll();
}
