import { consumeRelayQueue } from "../services/relay-queue/consumer";
import { dispatchRelayOutbox } from "../services/relay-queue/dispatcher";
import { processNotificationDeletions } from "../services/notification-retention";
import { processResolvedVideoRetry, recoverExpiredVideoLeases } from "../services/resolved-video-retry";
import { routeRequest } from "./router";
import { cacheXRepostVideo, queueXRepostAfterRelay } from "../services/x-repost-auto-queue";
import { notifyDueXReposts } from "../routes/x-repost";
import {
  runOneDuePublisher,
  reconcileOnePublisher,
  notifyOnePublishedX,
} from "../services/x-publish-pipeline";
import { json } from "../http/response";
import { getErrorMessage } from "../lib/errors";
import {
  debugError,
  debugUrl,
  relayDebug,
  relayTraceId,
  withRelayTrace,
  withRelayTraceResponse,
} from "../lib/debug";
import type { Env } from "../types";
import { withMediaVariants } from "../lib/media-variants-response";

const worker = {
  async queue(
    batch: MessageBatch<unknown>,
    env: Env,
  ): Promise<void> {
    await consumeRelayQueue(batch, env);
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const traceId = relayTraceId(request);
    const tracedRequest = withRelayTrace(request, traceId);
    const startedAt = Date.now();
    const path = new URL(tracedRequest.url).pathname;
    const candidatePaths = new Set(["/send", "/resolve-and-send", "/media/register"]);
    const mayEnqueue = candidatePaths.has(path) &&
      (tracedRequest.headers.get("Content-Type") || "").includes("application/json");
    // Clone before routing consumes the body. Non-JSON video uploads are never cloned.
    const queueRequest = mayEnqueue ? tracedRequest.clone() : null;
    relayDebug(env, traceId, "request.received", {
      method: tracedRequest.method,
      path: new URL(tracedRequest.url).pathname,
      contentType: tracedRequest.headers.get("Content-Type") || null,
      hasAuthorization: Boolean(tracedRequest.headers.get("Authorization")),
    });
    try {
      const routedResponse = await routeRequest(tracedRequest, env);

      if (
        tracedRequest.method === "POST" &&
        path === "/relay/queue" &&
        routedResponse.status === 202
      ) {
        relayDebug(env, traceId, "relay.queue.accepted", {});

        ctx.waitUntil(
          dispatchRelayOutbox(env).catch((error) => {
            console.warn(
              "[relay-queue] immediate dispatch failed",
              error instanceof Error ? error.name : "error",
            );
          }),
        );
      }

      const response = isMediaResponsePath(new URL(tracedRequest.url).pathname)
        ? await withMediaVariants(routedResponse)
        : routedResponse;
      if (queueRequest && response.ok) {
        ctx.waitUntil(
          queueXRepostAfterRelay(queueRequest as unknown as Request, response.clone(), env)
            .then(async (item) => {
              if (item) await cacheXRepostVideo(env, item);
            })
            .catch((error) => console.warn("[x-repost] auto enqueue:", error)),
        );
      }
      relayDebug(env, traceId, "request.completed", {
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      return withRelayTraceResponse(response, traceId);
    } catch (error) {
      console.error("[media-relay] Unhandled request error", {
        method: tracedRequest.method,
        url: debugUrl(tracedRequest.url),
        error: getErrorMessage(error),
      });
      relayDebug(env, traceId, "request.unhandled-error", {
        durationMs: Date.now() - startedAt,
        error: debugError(error),
      });
      return withRelayTraceResponse(json(
        { ok: false, error: getErrorMessage(error), stage: "unhandled" },
        500,
      ), traceId);
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      dispatchRelayOutbox(env)
        .then((result) => {
          if (result.published || result.recovered) {
            console.info("[relay-queue]", result);
          }
        })
        .catch((error) => {
          console.warn(
            "[relay-queue] dispatch failed",
            error instanceof Error ? error.name : "error",
          );
        }),
    );


    // The minute-level cron is exclusive to relay recovery.
    // Existing scheduled workloads retain their cadence.
    if (_controller.cron === "* * * * *") return;

    ctx.waitUntil(processNotificationDeletions(env).catch(error => console.warn('[notifications] deletion failed', error)));
    if (new Date().getUTCMinutes() < 10) ctx.waitUntil((async () => {
      try { await recoverExpiredVideoLeases(env); await processResolvedVideoRetry(env); }
      catch (error) { console.warn('[video-retry] hourly processing failed', error); }
    })());
    ctx.waitUntil((async () => {
      try {
        if (env.X_PUBLISH_AUTO_ENABLED !== "true") await notifyDueXReposts(env);
        await reconcileOnePublisher(env);
        if (env.X_PUBLISH_AUTO_ENABLED === "true") await runOneDuePublisher(env);
        await notifyOnePublishedX(env);
      } catch (error) {
        // Never retry potentially successful provider writes automatically.
        console.warn("[x-publish] scheduled reconciliation unavailable",
          error instanceof Error ? error.name : "error");
      }
    })());
  },
};

function isMediaResponsePath(pathname: string): boolean {
  return pathname === "/send" ||
    pathname === "/resolve" ||
    pathname === "/resolve-and-send" ||
    pathname === "/batch" ||
    pathname === "/media/check" ||
    pathname === "/media/register";
}

export default worker;
