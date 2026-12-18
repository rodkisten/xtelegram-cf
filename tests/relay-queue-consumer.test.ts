import assert from "node:assert/strict";
import { test } from "node:test";

import type { Env } from "../src/types.ts";
import { createTestDb } from "./helpers/d1.ts";

import {
  enqueueRelayJobs,
  getRelayJob,
} from "../src/services/relay-queue/repository.ts";

import {
  consumeRelayQueue,
} from "../src/services/relay-queue/consumer.ts";

function fakeBatch(jobId: string) {
  let acknowledgements = 0;
  let retries = 0;

  const batch = {
    messages: [{
      body: { version: 1, jobId },
      ack() { acknowledgements++; },
      retry() { retries++; },
    }],
  } as unknown as MessageBatch<unknown>;

  return {
    batch,
    get acknowledgements() { return acknowledgements; },
    get retries() { return retries; },
  };
}

async function setup() {
  const { db } = createTestDb();

  const jobs = await enqueueRelayJobs(db, {
    destination: "-100123:42",
    items: [{
      url: "https://x.com/rod/status/123456",
      action: "like",
    }],
  });

  const env = {
    RELAY_DB: db,
    RELAY_TOKEN: "test-token",
  } as Env;

  return {
    db,
    env,
    job: jobs[0]!,
  };
}

test("consumer delivers once despite repeated queue messages", async () => {
  const { db, env, job } = await setup();
  let calls = 0;

  const deliver = async (request: Request) => {
    calls++;

    const body = await request.json() as {
      channel: string;
      force: boolean;
    };

    assert.equal(body.channel, job.destination);
    assert.equal(body.force, false);

    return Response.json({
      ok: true,
      channels: {
        covered: [job.destination],
      },
    });
  };

  const first = fakeBatch(job.id);
  const repeated = fakeBatch(job.id);

  await consumeRelayQueue(first.batch, env, deliver);
  await consumeRelayQueue(repeated.batch, env, deliver);

  assert.equal(calls, 1);
  assert.equal(first.acknowledgements, 1);
  assert.equal(repeated.acknowledgements, 1);

  assert.equal(
    (await getRelayJob(db, job.id))?.status,
    "sent",
  );
});

test("consumer preserves ambiguous delivery without resending", async () => {
  const { db, env, job } = await setup();

  const message = fakeBatch(job.id);

  await consumeRelayQueue(
    message.batch,
    env,
    async () => {
      throw Error("Connection interrupted");
    },
  );

  assert.equal(message.acknowledgements, 1);

  assert.equal(
    (await getRelayJob(db, job.id))?.status,
    "uncertain",
  );
});

test("consumer persists a rate-limited delivery for retry", async () => {
  const { db, env, job } = await setup();

  const message = fakeBatch(job.id);

  await consumeRelayQueue(
    message.batch,
    env,
    async () => Response.json(
      { ok: false },
      {
        status: 429,
        headers: { "Retry-After": "120" },
      },
    ),
  );

  assert.equal(message.acknowledgements, 1);

  assert.equal(
    (await getRelayJob(db, job.id))?.status,
    "retry",
  );
});
