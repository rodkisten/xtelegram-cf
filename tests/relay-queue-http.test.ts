import assert from "node:assert/strict";
import { test } from "node:test";

import type { Env } from "../src/types.ts";
import { routeRequest } from "../src/app/router.ts";
import { createTestDb } from "./helpers/d1.ts";

const token = "test-relay-token";
const destination = "-100123:42";

function setup() {
  const { db, sqlite } = createTestDb();

  const env = {
    RELAY_DB: db,
    RELAY_TOKEN: token,
    TELEGRAM_CHAT_ID: destination,
  } as Env;

  return { env, sqlite };
}

function request(
  path: string,
  body: unknown,
  authorized = true,
) {
  return new Request(
    "https://relay.example" + path,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authorized
          ? { Authorization: "Bearer " + token }
          : {}),
      },
      body: JSON.stringify(body),
    },
  );
}

function submission() {
  return {
    destination,
    items: [{
      url: "https://x.com/rod/status/123456",
      action: "like",
    }],
  };
}

test("rejects unauthorized submissions", async () => {
  const { env, sqlite } = setup();

  const response = await routeRequest(
    request("/relay/queue", submission(), false),
    env,
  );

  assert.equal(response.status, 401);

  const row = sqlite.prepare(
    "SELECT COUNT(*) AS count FROM relay_delivery_jobs",
  ).get();

  assert.equal(row?.count, 0);
});

test("rejects unauthorized status queries", async () => {
  const { env } = setup();

  const response = await routeRequest(
    request(
      "/relay/queue/status",
      { ids: [crypto.randomUUID()] },
      false,
    ),
    env,
  );

  assert.equal(response.status, 401);
});

test("returns durable acceptance, not delivery", async () => {
  const { env } = setup();

  const response = await routeRequest(
    request("/relay/queue", submission()),
    env,
  );

  assert.equal(response.status, 202);

  const result = await response.json() as any;

  assert.equal(result.accepted, true);
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].status, "queued");
  assert.equal(result.jobs[0].sentAt, null);
});

test("repeated HTTP submissions are idempotent", async () => {
  const { env } = setup();

  const submit = async () => {
    const response = await routeRequest(
      request("/relay/queue", submission()),
      env,
    );

    assert.equal(response.status, 202);
    return await response.json() as any;
  };

  const first = await submit();
  const second = await submit();

  assert.equal(
    first.jobs[0].id,
    second.jobs[0].id,
  );
});

test("returns persisted status and missing IDs", async () => {
  const { env } = setup();

  const accepted = await routeRequest(
    request("/relay/queue", submission()),
    env,
  );

  assert.equal(accepted.status, 202);

  const result = await accepted.json() as any;
  const id = result.jobs[0].id;
  const missing = crypto.randomUUID();

  const response = await routeRequest(
    request("/relay/queue/status", {
      ids: [id, missing],
    }),
    env,
  );

  assert.equal(response.status, 200);

  const status = await response.json() as any;

  assert.equal(status.jobs[0].id, id);
  assert.equal(status.jobs[0].status, "queued");
  assert.deepEqual(status.missing, [missing]);
});

test("rejects invalid batches without persistence", async () => {
  const { env, sqlite } = setup();

  const invalid = [
    { destination, items: [] },
    {
      destination,
      items: Array.from(
        { length: 51 },
        () => submission().items[0],
      ),
    },
    {
      destination,
      items: [{
        url: "https://example.com/status/123",
        action: "like",
      }],
    },
    {
      destination: "@unresolved",
      items: submission().items,
    },
  ];

  for (const body of invalid) {
    const response = await routeRequest(
      request("/relay/queue", body),
      env,
    );

    assert.equal(response.status, 422);
  }

  const row = sqlite.prepare(
    "SELECT COUNT(*) AS count FROM relay_delivery_jobs",
  ).get();

  assert.equal(row?.count, 0);
});

test("uses the configured default destination", async () => {
  const { env } = setup();

  const response = await routeRequest(
    request("/relay/queue", {
      items: submission().items,
    }),
    env,
  );

  assert.equal(response.status, 202);

  const result = await response.json() as any;

  assert.equal(result.destination, destination);
  assert.equal(result.jobs[0].destination, destination);
});
