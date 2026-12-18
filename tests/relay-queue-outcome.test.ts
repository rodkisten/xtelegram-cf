import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyRelayDelivery,
} from "../src/services/relay-queue/outcome.ts";

const destination = "-100123:42";

test("confirms an explicitly covered destination", () => {
  const result = classifyRelayDelivery(
    200,
    { channels: { covered: [destination] } },
    destination,
    1,
  );

  assert.equal(result.status, "sent");
});

test("HTTP 200 alone is not delivery confirmation", () => {
  assert.equal(
    classifyRelayDelivery(
      200,
      { ok: true },
      destination,
      1,
    ).status,
    "uncertain",
  );
});

test("accepts confirmed historical delivery", () => {
  assert.equal(
    classifyRelayDelivery(
      409,
      {
        channels: {
          notSent: [{
            channelId: destination,
            reason: "already_sent",
          }],
        },
      },
      destination,
      1,
    ).status,
    "sent",
  );
});

test("never confirms another Telegram topic", () => {
  assert.equal(
    classifyRelayDelivery(
      200,
      { channels: { covered: ["-100123:43"] } },
      destination,
      1,
    ).status,
    "uncertain",
  );
});

test("preserves partial delivery for reconciliation", () => {
  assert.equal(
    classifyRelayDelivery(
      207,
      {
        partial: true,
        channels: { covered: [destination] },
      },
      destination,
      1,
    ).status,
    "uncertain",
  );
});

test("does not blindly retry gateway failures", () => {
  for (const status of [500, 502, 503, 504]) {
    assert.equal(
      classifyRelayDelivery(
        status,
        {},
        destination,
        1,
      ).status,
      "uncertain",
    );
  }
});

test("rate limits honor server retry delay", () => {
  const result = classifyRelayDelivery(
    429,
    {},
    destination,
    1,
    "120",
  );

  assert.equal(result.status, "retry");

  if (result.status === "retry") {
    assert.equal(result.delaySeconds, 120);
  }
});

test("invalid input is a terminal failure", () => {
  assert.equal(
    classifyRelayDelivery(
      422,
      {},
      destination,
      1,
    ).status,
    "failed",
  );
});
