import assert from "node:assert/strict";
import { test } from "node:test";

import { createTestDb } from "./helpers/d1.ts";

import {
  enqueueRelayJobs,
  getRelayJob,
  claimRelayJob,
  finishRelayJob,
  recoverExpiredRelayClaims,
} from "../src/services/relay-queue/repository.ts";

const destination = "-100123:42";

const items = [
  {
    url: "https://x.com/rod/status/123456",
    action: "like" as const,
  },
  {
    url: "https://x.com/rod/status/789012",
    action: "like" as const,
  },
];

test("persists jobs and outbox atomically", async () => {
  const { db, sqlite } = createTestDb();

  const jobs = await enqueueRelayJobs(db, {
    destination,
    items,
  });

  assert.equal(jobs.length, 2);

  const row = sqlite.prepare(
    "SELECT COUNT(*) AS count FROM relay_delivery_outbox",
  ).get();

  assert.equal(row?.count, 2);
  assert.ok(jobs.every((job) => job.status === "queued"));
});

test("repeated submission returns existing jobs", async () => {
  const { db } = createTestDb();

  const first = await enqueueRelayJobs(db, {
    destination,
    items,
  });

  const second = await enqueueRelayJobs(db, {
    destination,
    items,
  });

  assert.deepEqual(
    first.map((job) => job.id).sort(),
    second.map((job) => job.id).sort(),
  );
});

test("serializes deliveries to the same destination", async () => {
  const { db } = createTestDb();

  const jobs = await enqueueRelayJobs(db, {
    destination,
    items,
  });

  const first = await claimRelayJob(db, jobs[0]!.id);

  assert.ok(first);

  assert.equal(
    await claimRelayJob(db, jobs[1]!.id),
    null,
  );

  assert.equal(
    await finishRelayJob(db, first, {
      status: "sent",
      result: { confirmed: true },
    }),
    true,
  );

  assert.ok(await claimRelayJob(db, jobs[1]!.id));
});

test("different Telegram topics can progress independently", async () => {
  const { db } = createTestDb();

  const first = await enqueueRelayJobs(db, {
    destination,
    items: [items[0]!],
  });

  const second = await enqueueRelayJobs(db, {
    destination: "-100123:43",
    items: [items[0]!],
  });

  assert.ok(await claimRelayJob(db, first[0]!.id));
  assert.ok(await claimRelayJob(db, second[0]!.id));
});

test("expired leases become uncertain", async () => {
  const { db, sqlite } = createTestDb();

  const jobs = await enqueueRelayJobs(db, {
    destination,
    items: [items[0]!],
  });

  const id = jobs[0]!.id;

  assert.ok(await claimRelayJob(db, id));

  sqlite.prepare(`
    UPDATE relay_delivery_jobs
    SET lease_until = unixepoch() - 1
    WHERE id = ?
  `).run(id);

  assert.equal(await recoverExpiredRelayClaims(db), 1);

  assert.equal(
    (await getRelayJob(db, id))?.status,
    "uncertain",
  );

  assert.equal(await claimRelayJob(db, id), null);
});

test("a retry is persisted with a future schedule", async () => {
  const { db } = createTestDb();

  const jobs = await enqueueRelayJobs(db, {
    destination,
    items: [items[0]!],
  });

  const claim = await claimRelayJob(db, jobs[0]!.id);

  assert.ok(claim);

  await finishRelayJob(db, claim, {
    status: "retry",
    error: "Rate limited",
    delaySeconds: 120,
  });

  const job = await getRelayJob(db, claim.job.id);

  assert.equal(job?.status, "retry");
  assert.ok(job!.next_at > Date.now() / 1000);
  assert.equal(await claimRelayJob(db, claim.job.id), null);
});
