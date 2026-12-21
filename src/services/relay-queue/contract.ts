export const RELAY_QUEUE_BATCH_LIMIT = 50;
export const RELAY_QUEUE_MAX_ATTEMPTS = 12;
export const RELAY_QUEUE_LEASE_SECONDS = 1800;

export type RelayQueueAction =
  | "like"
  | "retweet"
  | "bookmark"
  | "manual";

export type RelayJobStatus =
  | "queued"
  | "processing"
  | "retry"
  | "uncertain"
  | "sent"
  | "failed"
  | "cancelled";

export interface RelayQueueMessage {
  version: 1;
  jobId: string;
}

export interface RelayQueueInput {
  url: string;
  action: RelayQueueAction;
}

export interface RelayQueueJob {
  id: string;
  identity: string;
  source_url: string;
  destination: string;
  action: RelayQueueAction;
  status: RelayJobStatus;
  attempts: number;
  next_at: number;
  lease_token: string | null;
  lease_until: number | null;
  last_error: string | null;
  result_json: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
}

export function normalizeQueueTweet(value: unknown) {
  if (typeof value !== "string") {
    throw Error("Tweet URL must be a string");
  }

  const url = new URL(value);

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !["x.com", "twitter.com", "www.x.com", "www.twitter.com"]
      .includes(url.hostname)
  ) {
    throw Error("Invalid X tweet origin");
  }

  const match = url.pathname.match(
    /^\/([a-zA-Z0-9_]{1,15})\/status\/(\d{1,20})\/?$/
  );

  const internal = url.pathname.match(
    /^\/i\/(?:web\/)?status\/(\d{1,20})\/?$/
  );

  const id = match?.[2] ?? internal?.[1];

  if (!id) {
    throw Error("Invalid X tweet identity");
  }

  return {
    id,
    url: match && !internal
      ? `https://x.com/${match[1]}/status/${id}`
      : `https://x.com/i/status/${id}`,
  };
}

export function queueIdentity(
  tweetId: string,
  destination: string,
): string {
  if (!/^\d{1,20}$/.test(tweetId)) {
    throw Error("Invalid tweet ID");
  }

  const channel = destination.trim();

  if (!/^-?\d+(?::\d+)?$/.test(channel)) {
    throw Error("Invalid effective Telegram destination");
  }

  return JSON.stringify(["x", tweetId, channel]);
}

export function normalizeQueueAction(
  value: unknown,
): RelayQueueAction {
  switch (value) {
    case "like":
    case "retweet":
    case "bookmark":
    case "manual":
      return value;
    default:
      throw Error("Invalid relay action");
  }
}

export function isRelayQueueMessage(
  value: unknown,
): value is RelayQueueMessage {
  if (!value || typeof value !== "object") return false;

  const row = value as Record<string, unknown>;

  return (
    row.version === 1 &&
    typeof row.jobId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(row.jobId)
  );
}
