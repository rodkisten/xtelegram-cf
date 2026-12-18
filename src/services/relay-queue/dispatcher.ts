import {
  type RelayQueueMessage,
} from "./contract";

import {
  recoverExpiredRelayClaims,
} from "./repository";

export interface RelayDispatchEnv {
  RELAY_DB: D1Database;
  RELAY_DELIVERY_QUEUE?: Queue<RelayQueueMessage>;
}

export interface RelayDispatchResult {
  recovered: number;
  published: number;
  available: boolean;
}

export async function dispatchRelayOutbox(
  env: RelayDispatchEnv,
): Promise<RelayDispatchResult> {
  const recovered = await recoverExpiredRelayClaims(
    env.RELAY_DB,
  );

  const queue = env.RELAY_DELIVERY_QUEUE;

  if (!queue) {
    return {
      recovered,
      published: 0,
      available: false,
    };
  }

  const rows = await env.RELAY_DB.prepare(`
    UPDATE relay_delivery_outbox
    SET
      available_at = unixepoch() + 300,
      attempts = attempts + 1
    WHERE job_id IN (
      SELECT outbox.job_id
      FROM relay_delivery_outbox AS outbox
      JOIN relay_delivery_jobs AS job
        ON job.id = outbox.job_id
      WHERE outbox.available_at <= unixepoch()
        AND job.next_at <= unixepoch()
        AND job.status IN ('queued', 'retry')
      ORDER BY
        outbox.available_at,
        outbox.created_at
      LIMIT 50
    )
    RETURNING job_id
  `).all<{ job_id: string }>();

  if (!rows.results.length) {
    return {
      recovered,
      published: 0,
      available: true,
    };
  }

  await queue.sendBatch(
    rows.results.map(({ job_id }) => ({
      body: {
        version: 1 as const,
        jobId: job_id,
      },
    })),
  );

  return {
    recovered,
    published: rows.results.length,
    available: true,
  };
}
