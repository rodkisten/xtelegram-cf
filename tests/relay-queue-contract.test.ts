import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeQueueTweet,
  normalizeQueueAction,
  queueIdentity,
  isRelayQueueMessage,
} from "../src/services/relay-queue/contract";

test("normalizes native tweet URLs", () => {
  assert.deepEqual(
    normalizeQueueTweet("https://x.com/rod/status/123?s=20"),
    {
      id: "123",
      url: "https://x.com/rod/status/123",
    },
  );
});

test("normalizes legacy Twitter URLs", () => {
  assert.equal(
    normalizeQueueTweet("https://twitter.com/rod/status/123").id,
    "123",
  );
});

test("accepts internal canonical tweet URLs", () => {
  assert.equal(
    normalizeQueueTweet("https://x.com/i/status/123").id,
    "123",
  );
});

test("preserves large numeric tweet identities", () => {
  assert.equal(
    normalizeQueueTweet(
      "https://x.com/rod/status/2117374502367850555"
    ).id,
    "2117374502367850555",
  );
});

test("rejects unsafe tweet origins and paths", () => {
  for (const url of [
    "http://x.com/rod/status/123",
    "https://x.com.evil.test/rod/status/123",
    "https://user@x.com/rod/status/123",
    "https://x.com:8080/rod/status/123",
    "https://x.com/rod/likes",
    "https://x.com/rod/status/not-a-number",
  ]) {
    assert.throws(() => normalizeQueueTweet(url));
  }
});

test("deduplicates independently of social action", () => {
  assert.equal(
    queueIdentity("123", "-100123:73"),
    queueIdentity("123", " -100123:73 "),
  );
});

test("keeps Telegram topics independent", () => {
  assert.notEqual(
    queueIdentity("123", "-100123:73"),
    queueIdentity("123", "-100123:74"),
  );
});

test("rejects unresolved destinations", () => {
  for (const value of ["", "default", "@channel", "abc"]) {
    assert.throws(() => queueIdentity("123", value));
  }
});

test("validates supported social actions", () => {
  for (const action of [
    "like",
    "retweet",
    "bookmark",
    "manual",
  ]) {
    assert.equal(normalizeQueueAction(action), action);
  }

  assert.throws(() => normalizeQueueAction("unlike"));
});

test("queue messages contain a versioned job reference", () => {
  assert.equal(
    isRelayQueueMessage({
      version: 1,
      jobId: crypto.randomUUID(),
    }),
    true,
  );

  assert.equal(isRelayQueueMessage(null), false);
  assert.equal(
    isRelayQueueMessage({ version: 2, jobId: "invalid" }),
    false,
  );
});

test("normalizes internal URLs without inventing an author", () => {
  for (const path of ["/i/status/123", "/i/web/status/123"]) {
    assert.deepEqual(normalizeQueueTweet("https://x.com" + path), {
      id: "123",
      url: "https://x.com/i/status/123",
    });
  }
});

test("author permalinks and internal URLs share a delivery identity", () => {
  const direct = normalizeQueueTweet("https://twitter.com/rod/status/123");
  const internal = normalizeQueueTweet("https://x.com/i/web/status/123");
  assert.equal(direct.url, "https://x.com/rod/status/123");
  assert.equal(
    queueIdentity(direct.id, "-100123:73"),
    queueIdentity(internal.id, "-100123:73"),
  );
});
