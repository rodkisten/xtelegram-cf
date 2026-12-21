import type { Env } from "../types";
import { json } from "../http/response";

import {
  parseTelegramDestination,
  resolveDefaultTelegramChatId,
} from "../services/channels";

import {
  normalizeQueueTweet,
  normalizeQueueAction,
  RELAY_QUEUE_BATCH_LIMIT,
  type RelayQueueJob,
} from "../services/relay-queue/contract";

import {
  enqueueRelayJobs,
  getRelayJob,
  retryRejectedResolverJob,
} from "../services/relay-queue/repository";

function publicJob(job: RelayQueueJob) {
  let diagnostics: unknown;
  if (job.status !== "sent" && job.result_json) {
    try {
      const result = JSON.parse(job.result_json);
      if (Array.isArray(result?.resolverAttempts)) {
        diagnostics = result.resolverAttempts;
      }
    } catch {}
  }
  return {
    id: job.id,
    url: job.source_url,
    destination: job.destination,
    action: job.action,
    status: job.status,
    attempts: job.attempts,
    nextAt: job.next_at,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    sentAt: job.sent_at,
    error: job.last_error,
    resolverAttempts: diagnostics,
  };
}

async function readBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await request.text();

    if (raw.length > 65536) return null;

    const value: unknown = JSON.parse(raw);

    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      return null;
    }

    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function handleRelayQueueSubmit(
  request: Request,
  env: Env,
): Promise<Response> {
  const body = await readBody(request);

  if (!body) {
    return json({
      ok: false,
      error: "Invalid queue request",
    }, 400);
  }

  if (!env.RELAY_DB) {
    return json({
      ok: false,
      error: "Relay database unavailable",
    }, 503);
  }

  const rawDestination =
    body.destination ??
    resolveDefaultTelegramChatId(env);

  const destination =
    typeof rawDestination === "string"
      ? parseTelegramDestination(rawDestination)
      : null;

  if (
    !destination ||
    !/^-?\d+(?::\d+)?$/.test(destination.key)
  ) {
    return json({
      ok: false,
      error: "A numeric Telegram destination is required",
    }, 422);
  }

  if (
    !Array.isArray(body.items) ||
    body.items.length === 0 ||
    body.items.length > RELAY_QUEUE_BATCH_LIMIT
  ) {
    return json({
      ok: false,
      error: "Expected between 1 and 50 items",
    }, 422);
  }

  let items;

  try {
    items = body.items.map((value: unknown) => {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value)
      ) {
        throw Error("Invalid queue item");
      }

      const item = value as Record<string, unknown>;

      return {
        url: normalizeQueueTweet(item.url).url,
        action: normalizeQueueAction(item.action),
      };
    });
  } catch (error) {
    return json({
      ok: false,
      error: error instanceof Error
        ? error.message
        : "Invalid queue item",
    }, 422);
  }

  try {
    const jobs = await enqueueRelayJobs(
      env.RELAY_DB,
      {
        destination: destination.key,
        items,
      },
    );

    return json({
      ok: true,
      accepted: true,
      destination: destination.key,
      requested: items.length,
      unique: jobs.length,
      jobs: jobs.map(publicJob),
    }, 202);
  } catch {
    return json({
      ok: false,
      error: "Queue persistence unavailable",
      retryable: true,
    }, 503);
  }
}

export async function handleRelayQueueStatus(
  request: Request,
  env: Env,
): Promise<Response> {
  const body = await readBody(request);

  if (
    !body ||
    !Array.isArray(body.ids) ||
    body.ids.length === 0 ||
    body.ids.length > RELAY_QUEUE_BATCH_LIMIT ||
    body.ids.some(
      (id: unknown) =>
        typeof id !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(id),
    )
  ) {
    return json({
      ok: false,
      error: "Expected between 1 and 50 job IDs",
    }, 422);
  }

  if (!env.RELAY_DB) {
    return json({
      ok: false,
      error: "Relay database unavailable",
    }, 503);
  }

  try {
    const ids = [...new Set<string>(body.ids)];

    const rows = await Promise.all(
      ids.map((id) => getRelayJob(env.RELAY_DB, id)),
    );

    const jobs = rows.filter(
      (row): row is RelayQueueJob => row !== null,
    );

    const found = new Set(jobs.map((job) => job.id));

    return json({
      ok: true,
      jobs: jobs.map(publicJob),
      missing: ids.filter((id) => !found.has(id)),
    });
  } catch {
    return json({
      ok: false,
      error: "Queue status unavailable",
      retryable: true,
    }, 503);
  }
}

export async function handleRelayQueueRetry(
  request: Request,
  env: Env,
): Promise<Response> {
  const body = await readBody(request);
  if (
    !body ||
    typeof body.id !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(body.id) ||
    typeof body.expectedError !== "string" ||
    body.expectedError.length > 2000 ||
    typeof body.url !== "string"
  ) {
    return json({ ok: false, error: "Invalid retry request" }, 422);
  }
  if (!env.RELAY_DB) {
    return json({ ok: false, error: "Relay database unavailable" }, 503);
  }
  try {
    normalizeQueueTweet(body.url);
  } catch {
    return json({ ok: false, error: "Invalid tweet URL" }, 422);
  }
  try {
    const job = await retryRejectedResolverJob(
      env.RELAY_DB, body.id, body.expectedError, body.url,
    );
    return job
      ? json({ ok: true, job: publicJob(job) }, 202)
      : json({ ok: false, error: "Job is not eligible for recovery" }, 409);
  } catch {
    return json({ ok: false, error: "Queue recovery unavailable" }, 503);
  }
}
