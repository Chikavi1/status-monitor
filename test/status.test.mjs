import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
const { default: worker } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);

function setup(t, initial = {}) {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  });

  const values = new Map(Object.entries(initial));
  const cacheValues = new Map();
  const calls = { reads: 0, writes: 0, checks: 0, signals: [] };
  const failures = { read: false, write: false };
  const outcomes = new Map();
  const kv = {
    async get(key) {
      calls.reads++;
      if (failures.read) throw new Error("KV read failed");
      return values.has(key) ? structuredClone(values.get(key)) : null;
    },
    async put(key, value) {
      calls.writes++;
      if (failures.write) throw new Error("KV write failed");
      values.set(key, JSON.parse(value));
    }
  };
  globalThis.fetch = async (url, options) => {
    calls.checks++;
    calls.signals.push(options.signal);
    const outcome = outcomes.get(new URL(url).hostname);
    if (outcome instanceof Error) throw outcome;
    if (typeof outcome === "function") return outcome(options);
    return new Response(null, { status: outcome || 200 });
  };
  globalThis.caches = {
    default: {
      async match(request) {
        return cacheValues.get(request.url)?.clone();
      },
      async put(request, response) {
        cacheValues.set(request.url, response.clone());
      }
    }
  };
  const pending = [];
  const ctx = { waitUntil: promise => pending.push(promise) };
  async function flush() {
    await Promise.all(pending.splice(0));
  }
  async function cron() {
    await worker.scheduled({}, { STATUS_KV: kv }, ctx);
    await flush();
  }
  async function request(path = "/api/status") {
    const response = await worker.fetch(
      new Request(`https://status.example${path}`), { STATUS_KV: kv }, ctx
    );
    await flush();
    return { statusCode: response.status, body: await response.json() };
  }
  return { values, cacheValues, calls, failures, outcomes, cron, request };
}

test("cron avoids duplicate writes and public requests use the cache", async t => {
  const app = setup(t);
  await app.cron();
  assert.equal(app.calls.checks, 4);
  assert.equal(app.calls.writes, 1);
  assert.ok(app.calls.signals.every(signal => signal instanceof AbortSignal));

  await app.cron();
  assert.equal(app.calls.checks, 8);
  assert.equal(app.calls.writes, 1);

  const first = await app.request();
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.status, "operational");
  assert.equal(first.body.services.length, 4);
  const reads = app.calls.reads;
  const second = await app.request();
  assert.equal(second.body.status, "operational");
  assert.equal(app.calls.reads, reads);
  assert.equal(app.calls.checks, 8);

  const saved = app.values.get("status:latest");
  saved.historyData.lastSampleHour--;
  app.values.set("status:latest", saved);
  await app.cron();
  assert.equal(app.calls.writes, 2, "the next hourly history sample is saved");
});

test("visitor check returns live results without writing or changing the shared status", async t => {
  const app = setup(t);
  await app.cron();
  await app.request();
  const saved = structuredClone(app.values.get("status:latest"));
  app.outcomes.set("finai-api.parroteer.app", 503);
  app.outcomes.set("logs.parroteer.app", new DOMException("timeout", "TimeoutError"));

  const live = await app.request("/api/status?check=1");
  assert.equal(live.statusCode, 200);
  assert.equal(live.body.source, "live-check");
  assert.equal(live.body.services[0].status, "outage");
  assert.equal(live.body.services[1].status, "unknown");
  assert.equal(live.body.services[1].lastKnownStatus, "operational");
  assert.equal(app.calls.checks, 8);
  assert.equal(app.calls.writes, 1);
  assert.deepEqual(app.values.get("status:latest"), saved);
  assert.equal((await app.request()).body.status, "operational");
  assert.equal(app.calls.checks, 8);
});

test("visitor check works when KV cannot provide history", async t => {
  const app = setup(t);
  app.failures.read = true;
  const live = await app.request("/api/status?check=1");
  assert.equal(live.statusCode, 200);
  assert.equal(live.body.status, "operational");
  assert.equal(live.body.historyUnavailable, true);
  assert.equal(live.body.history.slots.length, 90);
  assert.equal(app.calls.checks, 4);
  assert.equal(app.calls.writes, 0);
});

test("HTTP failures, timeouts and recovery update only relevant statuses", async t => {
  const app = setup(t);
  await app.cron();
  app.outcomes.set("finai-api.parroteer.app", 503);
  app.outcomes.set("logs.parroteer.app", new DOMException("timeout", "TimeoutError"));
  await app.cron();
  assert.equal(app.calls.writes, 2);

  const { body } = await app.request();
  assert.equal(body.status, "degraded");
  assert.equal(body.services[0].status, "outage");
  assert.equal(body.services[0].httpStatus, 503);
  assert.equal(body.services[1].status, "unknown");
  assert.equal(body.services[1].error, "Request timeout");
  assert.equal(body.services[1].lastKnownStatus, "operational");
  assert.ok(body.services[1].lastKnownChecked);
  assert.equal(body.services[1].lastKnown.httpStatus, 200);
  assert.equal(body.summary.down, 1);
  assert.equal(body.summary.unknown, 1);

  await app.cron();
  assert.equal(app.calls.writes, 2, "unchanged errors do not write again");
  app.outcomes.clear();
  await app.cron();
  assert.equal(app.calls.writes, 3);
});

test("checks run concurrently and a slow service times out after five seconds", async t => {
  const app = setup(t);
  app.outcomes.set("finai-api.parroteer.app", ({ signal }) => new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("timeout signal did not fire")), 7000);
    signal.addEventListener("abort", () => {
      clearTimeout(guard);
      reject(signal.reason);
    }, { once: true });
  }));
  const start = Date.now();
  const check = app.cron();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.calls.checks, 4, "all requests start before the slow one finishes");
  await check;
  const duration = Date.now() - start;
  assert.ok(duration >= 4900 && duration < 7000, `timeout took ${duration}ms`);
  const service = app.values.get("status:latest").services[0];
  assert.equal(service.status, "unknown");
  assert.equal(service.error, "Request timeout");
  assert.ok(service.responseTime >= 4900);
});

test("initially unknown status does not trigger live checks", async t => {
  const app = setup(t);
  const { body } = await app.request();
  assert.equal(body.status, "unknown");
  assert.equal(body.lastUpdated, null);
  assert.ok(body.services.every(service => service.status === "unknown"));
  assert.equal(app.calls.checks, 0);
  assert.equal(app.calls.writes, 0);
});

test("legacy history is migrated without discarding its samples", async t => {
  const app = setup(t);
  await app.cron();
  const snapshot = app.values.get("status:latest");
  const slot = Math.floor(Date.now() / (8 * 60 * 60 * 1000)) * 8 * 60 * 60 * 1000;
  const oldHistory = {
    lastSampleHour: Math.floor(Date.now() / 3600000),
    lastSampleConfigVersion: snapshot.configVersion,
    services: { finance: [{ slot, checks: 5, operational: 4 }] }
  };
  delete snapshot.schemaVersion;
  delete snapshot.historyData;
  app.values.set("status:latest", snapshot);
  app.values.set("status:history", oldHistory);
  await app.cron();
  assert.equal(app.values.get("status:latest").historyData.services.finance[0].checks, 5);
  assert.equal(app.values.get("status:latest").schemaVersion, 2);
});

test("orphaned legacy history is retained when the status key is missing", async t => {
  const slot = Math.floor(Date.now() / (8 * 60 * 60 * 1000)) * 8 * 60 * 60 * 1000;
  const app = setup(t, {
    "status:history": {
      services: { finance: [{ slot, checks: 5, operational: 4 }] }
    }
  });
  await app.cron();
  assert.equal(app.values.get("status:latest").historyData.services.finance[0].checks, 6);
});

test("all-unknown checks do not create empty hourly samples", async t => {
  const app = setup(t);
  for (const host of [
    "finai-api.parroteer.app", "logs.parroteer.app",
    "backup.parroteer.app", "vault.parroteer.app"
  ]) app.outcomes.set(host, new Error("network unavailable"));
  await app.cron();
  await app.cron();
  assert.equal(app.calls.writes, 1);
  assert.equal(app.values.get("status:latest").historyData.lastSampleHour, undefined);
});

test("KV failures preserve the previous result and are not hidden", async t => {
  const app = setup(t);
  await app.cron();
  const saved = structuredClone(app.values.get("status:latest"));
  app.failures.write = true;
  app.outcomes.set("finai-api.parroteer.app", 503);
  await assert.rejects(app.cron(), /KV write failed/);
  assert.deepEqual(app.values.get("status:latest"), saved);

  app.failures.read = true;
  await assert.rejects(app.cron(), /KV read failed/);
  assert.deepEqual(app.values.get("status:latest"), saved);
  const response = await app.request();
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.status, "unknown");
});

test("expired cache can preserve a last result on KV failure but not hide staleness", async t => {
  const app = setup(t);
  await app.cron();
  await app.request();
  const key = "https://status.example/__status_snapshot_v2";
  const cached = app.cacheValues.get(key);
  const snapshot = await cached.json();
  snapshot.updatedAt = new Date(Date.now() - 76 * 60 * 1000).toISOString();
  app.cacheValues.set(key, new Response(JSON.stringify(snapshot), {
    headers: { "X-Status-Cached-At": "0" }
  }));
  app.failures.read = true;
  const { statusCode, body } = await app.request();
  assert.equal(statusCode, 200);
  assert.equal(body.source, "cache-fallback");
  assert.equal(body.status, "unknown");
  assert.equal(body.services[0].lastKnownStatus, "operational");
});
