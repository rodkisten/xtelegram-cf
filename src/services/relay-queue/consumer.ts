import type { Env } from "../../types";
import { routeRequest } from "../../app/router";

import {
  isRelayQueueMessage,
} from "./contract";

import {
  claimRelayJob,
  finishRelayJob,
} from "./repository";

import type {
  RelayQueueOutcome,
} from "./repository";

import {
  classifyRelayDelivery,
} from "./outcome";

export async function consumeRelayQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  deliver = routeRequest,
): Promise<void> {
  for (const message of batch.messages) {
    if (!isRelayQueueMessage(message.body)) {
      message.ack();
      continue;
    }

    try {
      const claim = await claimRelayJob(
        env.RELAY_DB,
        message.body.jobId,
      );

      if (!claim) {
        // D1 and the outbox remain authoritative.
        message.ack();
        continue;
      }

      let outcome: RelayQueueOutcome;

      try {
        const request = new Request(
          "https://relay.internal/resolve-and-send",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${env.RELAY_TOKEN}`,
            },
            body: JSON.stringify({
              url: claim.job.source_url,
              channel: claim.job.destination,
              force: false,
              includeThumbnail: false,
              metadata: {
                source: "x3",
                action: claim.job.action,
                relayJobId: claim.job.id,
              },
            }),
          },
        );

        // Prevent automatic username routing from adding
        // destinations outside this durable job.
        const deliveryEnv: Env = {
          ...env,
          TELEGRAM_USERNAME_CHANNEL_MAP_JSON: "{}",
        };

        const response = await deliver(
          request,
          deliveryEnv,
        );

        const payload: unknown = await response.json();

        outcome = classifyRelayDelivery(
          response.status,
          payload,
          claim.job.destination,
          claim.job.attempts,
          response.headers.get("Retry-After"),
        );
      } catch {
        // A network exception does not prove that Telegram
        // failed to accept the media.
        outcome = {
          status: "uncertain",
          error: "Delivery interrupted; reconciliation required",
        };
      }

      await finishRelayJob(
        env.RELAY_DB,
        claim,
        outcome,
      );

      message.ack();
    } catch {
      message.retry({ delaySeconds: 60 });
    }
  }
}
