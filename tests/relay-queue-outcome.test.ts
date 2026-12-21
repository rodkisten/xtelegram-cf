import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyRelayDelivery,
  resolverDiagnostics,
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

test("preserves structured failure codes without raw response text", () => {
  const result = classifyRelayDelivery(
    422,
    {
      stage: "social-resolver",
      error: "private response content",
      channels: {
        notSent: [
          { channelId: destination, reason: "cpu_heavy_disabled" },
          { channelId: "-100123:43", reason: "other_destination" },
        ],
      },
    },
    destination,
    1,
  );

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(
      result.error,
      "Relay delivery HTTP 422 · social-resolver, cpu_heavy_disabled",
    );
  }
});

test("rejects unstructured diagnostic values", () => {
  const result = classifyRelayDelivery(
    422,
    { code: "Bearer secret", stage: "https://private.example" },
    destination,
    1,
  );

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, "Relay delivery HTTP 422");
  }
});

test("retries explicit resolver outages before delivery", () => {
  const result = classifyRelayDelivery(
    503,
    {
      stage: "social-resolver",
      code: "resolver_temporarily_unavailable",
    },
    destination,
    2,
    "120",
  );
  assert.equal(result.status, "retry");
  if (result.status === "retry") {
    assert.equal(result.delaySeconds, 120);
  }
});

test("does not retry resolver outages with partial or covered delivery", () => {
  for (const extra of [
    { partial: true },
    { channels: { covered: [destination] } },
  ]) {
    assert.equal(
      classifyRelayDelivery(
        503,
        {
          stage: "social-resolver",
          code: "resolver_temporarily_unavailable",
          ...extra,
        },
        destination,
        2,
      ).status,
      "uncertain",
    );
  }
});

test("resolver diagnostics omit raw provider errors and preserve retry identity", () => {
  const payload = {
    stage: "social-resolver",
    code: "resolver_failed",
    attempts: [
      { provider: "fxtwitter", ok: false, durationMs: 42, error: "HTTP 404: secret" },
      { provider: "bad url https://secret", ok: false, error: "timeout secret" },
    ],
  };
  const result = classifyRelayDelivery(422, payload, destination, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.error, "Relay delivery HTTP 422 · resolver_failed, social-resolver");
  assert.deepEqual(result.result, resolverDiagnostics(payload));
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal(result.result.resolverAttempts[0].httpStatus, 404);
  assert.equal(result.result.resolverAttempts[1].provider, "unknown");
});
