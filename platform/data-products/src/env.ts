export interface Env {
  OBJECT_STORAGE: R2Bucket;
  /** Days kept "open" (recomputed each run) before a day is sealed; default 2. */
  SUMMARISER_OPEN_DAYS?: string;
  /** Cloudflare Access identity for the read surface. Set both (with the hostname
   * behind an Access app) to gate /products/* and /run/summarise. Unset = open. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

/** The CloudEvent shape published by the domain's outbox relay. `data.name`
 * (the whiskey) and `data.notes` (the review) are transport-only user content
 * — the consumer strips both (and never lands emails) before the
 * long-retention analytical layer. */
export interface WhiskeyEvent {
  id: string;
  source: string;
  specversion: "1.0";
  type: string;
  time: string;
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
