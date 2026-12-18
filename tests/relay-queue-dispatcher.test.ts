import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { createTestDb } from "./helpers/d1.ts";

import {
  dispatchRelayOutbox,
} from "../src/services/relay-queue/dispatcher.ts";

import type {
  RelayQueueMessage,
} from "../src/services/relay-queue/contract.ts";

function fixture() {
  const { db, sqlite } = createTestDb();
  const messages: RelayQueueMessage[] = [];

  function insert(
    tweetId: string,
    status = "queued",
    nextAt = 0,
  ) {
    const id = randomUUID();

    sqlite.prepare(`
      INSERT INTO relay_delivery_jobs (
        id,
        identity,
        source_url,
        destination,
        action,
        status,
        next_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      JSON.stringify(["x", tweetId, "-100123"]),
      `https://x.com/i/status/${tweetId}`,
      "-100123",
      "like",
      status,
      nextAt,
    );

    sqlite.prepare(`
      INSERT INTO relay_delivery_outbox (
        job_id,
        available_at
      ) VALUES (?, 0)
    `).run(id);

    return id;
  }

  const queue = {
    async sendBatch(
      batch: Array<{ body: RelayQueueMessage }>,
    ) {
      messages.push(
        ...batch.map((entry) => entry.body),
      );
    },
  } as unknown as Queue<RelayQueueMessage>;

  const env = {
    RELAY_DB: db,
    RELAY_DELIVERY_QUEUE: queue,
  };

  return {
    db,
    sqlite,
    messages,
    insert,
    env,
  };
}

test("publishes durable job references", async () => {
  const f = fixture();
  const id = f.insert("123");

  const result = await dispatchRelayOutbox(f.env);

  assert.equal(result.published, 1);
  assert.equal(result.available, true);

  assert.deepEqual(f.messages, [
    { version: 1, jobId: id },
  ]);

  const row = f.sqlite.prepare(`
    SELECT attempts, available_at
    FROM relay_delivery_outbox
    WHERE job_id = ?
  `).get(id);

  assert.equal(row?.attempts, 1);
  assert.ok(
    Number(row?.available_at) >
      Math.floor(Date.now() / 1000),
  );
});

test("does not immediately republish reserved jobs", async () => {
  const f = fixture();
  f.insert("123");

  await dispatchRelayOutbox(f.env);
  const second = await dispatchRelayOutbox(f.env);

  assert.equal(second.published, 0);
  assert.equal(f.messages.length, 1);
});

test("preserves jobs without a queue binding", async () => {
  const f = fixture();
  f.insert("123");

  const result = await dispatchRelayOutbox({
    RELAY_DB: f.db,
  });

  assert.equal(result.available, false);
  assert.equal(result.published, 0);

  const row = f.sqlite.prepare(`
    SELECT COUNT(*) AS count
    FROM relay_delivery_outbox
  `).get();

  assert.equal(row?.count, 1);
});

test("excludes terminal and future jobs", async () => {
  const f = fixture();

  f.insert("123", "sent");
  f.insert("124", "failed");
  f.insert("125", "uncertain");
  f.insert("126", "cancelled");

  f.insert(
    "127",
    "retry",
    Math.floor(Date.now() / 1000) + 3600,
  );

  const result = await dispatchRelayOutbox(f.env);

  assert.equal(result.published, 0);
  assert.equal(f.messages.length, 0);
});

test("limits publication to fifty jobs", async () => {
  const f = fixture();

  for (let i = 1; i <= 55; i++) {
    f.insert(String(i));
  }

  const first = await dispatchRelayOutbox(f.env);
  const second = await dispatchRelayOutbox(f.env);

  assert.equal(first.published, 50);
  assert.equal(second.published, 5);
  assert.equal(f.messages.length, 55);
});

test("recovers after transport publication failure", async () => {
  const f = fixture();
  const id = f.insert("123");

  const unavailable = {
    async sendBatch() {
      throw new Error("Transport unavailable");
    },
  } as unknown as Queue<RelayQueueMessage>;

  await assert.rejects(
    dispatchRelayOutbox({
      RELAY_DB: f.db,
      RELAY_DELIVERY_QUEUE: unavailable,
    }),
    /Transport unavailable/,
  );

  f.sqlite.prepare(`
    UPDATE relay_delivery_outbox
    SET available_at = 0
    WHERE job_id = ?
  `).run(id);

  const recovered = await dispatchRelayOutbox(f.env);

  assert.equal(recovered.published, 1);
  assert.equal(f.messages[0]?.jobId, id);
});
