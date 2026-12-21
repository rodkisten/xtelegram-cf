import {
  normalizeQueueTweet,
  normalizeQueueAction,
  queueIdentity,
  RELAY_QUEUE_BATCH_LIMIT,
  RELAY_QUEUE_LEASE_SECONDS,
  RELAY_QUEUE_MAX_ATTEMPTS,
  type RelayQueueInput,
  type RelayQueueJob,
} from "./contract";

export interface RelayQueueSubmission {
  destination: string;
  items: RelayQueueInput[];
}

export interface RelayQueueClaim {
  job: RelayQueueJob;
  token: string;
}

export type RelayQueueOutcome =
  | {
      status: "sent";
      result: unknown;
    }
  | {
      status: "retry";
      error: string;
      delaySeconds: number;
      result?: unknown;
    }
  | {
      status: "uncertain" | "failed";
      error: string;
      result?: unknown;
    };

export async function enqueueRelayJobs(
  db: D1Database,
  submission: RelayQueueSubmission,
): Promise<RelayQueueJob[]> {
  if (
    submission.items.length === 0 ||
    submission.items.length > RELAY_QUEUE_BATCH_LIMIT
  ) {
    throw Error("Invalid relay queue batch size");
  }

  const destination = submission.destination.trim();

  const unique = new Map<
    string,
    {
      id: string;
      identity: string;
      url: string;
      action: RelayQueueInput["action"];
    }
  >();

  for (const item of submission.items) {
    const tweet = normalizeQueueTweet(item.url);
    const action = normalizeQueueAction(item.action);
    const identity = queueIdentity(tweet.id, destination);

    if (!unique.has(identity)) {
      unique.set(identity, {
        id: crypto.randomUUID(),
        identity,
        url: tweet.url,
        action,
      });
    }
  }

  const statements: D1PreparedStatement[] = [];

  for (const item of unique.values()) {
    statements.push(
      db.prepare(`
        INSERT INTO relay_delivery_jobs (
          id, identity, source_url, destination, action
        )
        VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT(identity) DO NOTHING
      `).bind(
        item.id,
        item.identity,
        item.url,
        destination,
        item.action,
      ),
      db.prepare(`
        INSERT INTO relay_delivery_outbox (job_id)
        SELECT id
        FROM relay_delivery_jobs
        WHERE id = ?1
          AND status = 'queued'
        ON CONFLICT(job_id) DO NOTHING
      `).bind(item.id),
    );
  }

  await db.batch(statements);

  const identities = [...unique.keys()];
  const placeholders = identities.map(() => "?").join(", ");

  const result = await db.prepare(`
    SELECT *
    FROM relay_delivery_jobs
    WHERE identity IN (${placeholders})
    ORDER BY created_at, id
  `).bind(...identities).all<RelayQueueJob>();

  return result.results;
}

export async function getRelayJob(
  db: D1Database,
  id: string,
): Promise<RelayQueueJob | null> {
  return db.prepare(`
    SELECT *
    FROM relay_delivery_jobs
    WHERE id = ?1
  `).bind(id).first<RelayQueueJob>();
}

export async function claimRelayJob(
  db: D1Database,
  id: string,
): Promise<RelayQueueClaim | null> {
  const token = crypto.randomUUID();

  const job = await db.prepare(`
    UPDATE relay_delivery_jobs
    SET
      status = 'processing',
      attempts = attempts + 1,
      lease_token = ?2,
      lease_until = unixepoch() + ?3,
      updated_at = unixepoch()
    WHERE id = ?1
      AND status IN ('queued', 'retry')
      AND next_at <= unixepoch()
      AND attempts < ?4
      AND NOT EXISTS (
        SELECT 1
        FROM relay_delivery_jobs AS active
        WHERE active.destination =
          relay_delivery_jobs.destination
          AND active.status = 'processing'
      )
    RETURNING *
  `).bind(
    id,
    token,
    RELAY_QUEUE_LEASE_SECONDS,
    RELAY_QUEUE_MAX_ATTEMPTS,
  ).first<RelayQueueJob>();

  return job ? { job, token } : null;
}

export async function finishRelayJob(
  db: D1Database,
  claim: RelayQueueClaim,
  outcome: RelayQueueOutcome,
): Promise<boolean> {
  const exhausted =
    claim.job.attempts >= RELAY_QUEUE_MAX_ATTEMPTS;

  const status =
    outcome.status === "retry" && exhausted
      ? "failed"
      : outcome.status;

  const error =
    outcome.status === "sent"
      ? null
      : outcome.error.slice(0, 2000);

  const result =
    outcome.result === undefined ? null : JSON.stringify(outcome.result);

  const delay =
    outcome.status === "retry" &&
    Number.isFinite(outcome.delaySeconds)
      ? Math.min(
          86400,
          Math.max(5, Math.ceil(outcome.delaySeconds)),
        )
      : 60;

  const changes = await db.batch([
    db.prepare(`
      INSERT INTO relay_delivery_outbox (
        job_id, available_at
      )
      SELECT id, unixepoch() + ?3
      FROM relay_delivery_jobs
      WHERE id = ?1
        AND lease_token = ?2
        AND status = 'processing'
        AND ?4 = 'retry'
      ON CONFLICT(job_id) DO UPDATE SET
        available_at = excluded.available_at
    `).bind(
      claim.job.id,
      claim.token,
      delay,
      status,
    ),

    db.prepare(`
      DELETE FROM relay_delivery_outbox
      WHERE job_id = ?1
        AND ?3 <> 'retry'
        AND EXISTS (
          SELECT 1
          FROM relay_delivery_jobs
          WHERE id = ?1
            AND lease_token = ?2
            AND status = 'processing'
        )
    `).bind(
      claim.job.id,
      claim.token,
      status,
    ),

    db.prepare(`
      UPDATE relay_delivery_jobs
      SET
        status = ?3,
        last_error = ?4,
        result_json = ?5,
        next_at = unixepoch() + ?6,
        sent_at = CASE
          WHEN ?3 = 'sent' THEN unixepoch()
          ELSE sent_at
        END,
        lease_token = NULL,
        lease_until = NULL,
        updated_at = unixepoch()
      WHERE id = ?1
        AND lease_token = ?2
        AND status = 'processing'
    `).bind(
      claim.job.id,
      claim.token,
      status,
      error,
      result,
      status === "retry" ? delay : 0,
    ),
  ]);

  return (changes[2]?.meta.changes ?? 0) === 1;
}

export async function recoverExpiredRelayClaims(
  db: D1Database,
): Promise<number> {
  const result = await db.prepare(`
    UPDATE relay_delivery_jobs
    SET
      status = 'uncertain',
      lease_token = NULL,
      lease_until = NULL,
      last_error = 'Delivery lease expired; reconciliation required',
      updated_at = unixepoch()
    WHERE status = 'processing'
      AND lease_until <= unixepoch()
  `).run();

  return result.meta.changes ?? 0;
}

export async function listDueRelayJobs(
  db: D1Database,
  limit = 50,
): Promise<string[]> {
  const size = Math.min(
    100,
    Math.max(1, Math.trunc(limit)),
  );

  const result = await db.prepare(`
    SELECT outbox.job_id
    FROM relay_delivery_outbox AS outbox
    JOIN relay_delivery_jobs AS job
      ON job.id = outbox.job_id
    WHERE outbox.available_at <= unixepoch()
      AND job.next_at <= unixepoch()
      AND job.status IN ('queued', 'retry')
    ORDER BY outbox.available_at, outbox.created_at
    LIMIT ?1
  `).bind(size).all<{ job_id: string }>();

  return result.results.map((row) => row.job_id);
}

/** Explicit recovery only for jobs rejected before Telegram delivery. */
export async function retryRejectedResolverJob(
  db: D1Database,
  id: string,
  expectedError: string,
  sourceUrl: string,
): Promise<RelayQueueJob | null> {
  const tweet = normalizeQueueTweet(sourceUrl);
  const job = await getRelayJob(db, id);
  if (
    !job ||
    job.status !== "failed" ||
    job.sent_at !== null ||
    job.last_error !== expectedError ||
    !/^Relay delivery HTTP 422 · (?:resolver_failed, )?social-resolver$/.test(expectedError) ||
    job.identity !== queueIdentity(tweet.id, job.destination)
  ) {
    return null;
  }

  const changes = await db.batch([
    db.prepare(`
      INSERT INTO relay_delivery_outbox (job_id, available_at)
      SELECT id, unixepoch()
      FROM relay_delivery_jobs
      WHERE id = ?1 AND status = 'failed'
        AND sent_at IS NULL AND last_error = ?2
        AND lease_token IS NULL AND updated_at = ?3
      ON CONFLICT(job_id) DO UPDATE SET available_at = excluded.available_at
    `).bind(id, expectedError, job.updated_at),
    db.prepare(`
      UPDATE relay_delivery_jobs
      SET status = 'queued', attempts = 0, next_at = unixepoch(),
          source_url = ?4, last_error = NULL, result_json = NULL,
          updated_at = unixepoch()
      WHERE id = ?1 AND status = 'failed'
        AND sent_at IS NULL AND last_error = ?2
        AND lease_token IS NULL AND updated_at = ?3
    `).bind(id, expectedError, job.updated_at, tweet.url),
  ]);

  return changes[1]?.meta.changes === 1
    ? getRelayJob(db, id)
    : null;
}
