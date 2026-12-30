import assert from "node:assert/strict";
import test from "node:test";
import config from "../src/config.js";
import exampleConfig from "../src/config.example.js";
import { validateConfig } from "../src/config-validation.js";

const fixture = {
  site: {
    title: "Estado del sistema",
    companyName: "",
    logoUrl: "",
    faviconUrl: "",
    theme: "light",
    colors: { operational: "#18794e", degraded: "#b45309", outage: "#b93838" },
    showDescriptions: true,
    showLatency: true,
    showHistory: true
  },
  monitoring: { timeoutMs: 5000, refreshMs: 30000, liveCheckOnEntry: true },
  notifications: {
    enabled: false,
    url: "",
    message: "ALERTA: {{monitor.name}} cambio de {{previousStatus}} a {{monitor.status}}"
  },
  monitors: [
    { id: "finance", name: "Finance", description: "Finance API", url: "https://finance.example/health" },
    { id: "monitor", name: "Monitor", description: "Monitor API", url: "https://monitor.example/" },
    { id: "backups", name: "Backups", description: "Backups API", url: "https://backups.example/" },
    { id: "vault", name: "Vault", description: "Vault API", url: "https://vault.example/" }
  ]
};
const originalConfig = structuredClone(config);
let worker;
let renderPage;
try {
  Object.assign(config, structuredClone(fixture));
  ({ default: worker, renderPage } = await import("../src/index.js"));
} finally {
  Object.assign(config, originalConfig);
}

function setup(t, initial = {}, handler = worker) {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  });

  const values = new Map(Object.entries(initial));
  const cacheValues = new Map();
  const calls = { reads: 0, writes: 0, checks: 0, notifications: [], signals: [] };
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
    if (new URL(url).pathname === "/v1/alerts/telegram") {
      calls.notifications.push({ url: String(url), ...options });
      return new Response(null, { status: 200 });
    }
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
  async function cron(env = {}) {
    await handler.scheduled({}, { STATUS_KV: kv, ...env }, ctx);
    await flush();
  }
  async function request(path = "/api/status") {
    const response = await handler.fetch(
      new Request(`https://status.example${path}`), { STATUS_KV: kv }, ctx
    );
    await flush();
    return { statusCode: response.status, body: await response.json() };
  }
  return { values, cacheValues, calls, failures, outcomes, cron, request };
}

test("configuration validation rejects invalid monitors and presentation settings", () => {
  assert.doesNotThrow(() => validateConfig(config));
  assert.doesNotThrow(() => validateConfig(exampleConfig));
  const invalid = structuredClone(fixture);
  invalid.monitors[1].id = invalid.monitors[0].id;
  assert.throws(() => validateConfig(invalid), /id único/);

  invalid.monitors[1].id = "monitor";
  invalid.monitors[0].url = "http://example.com/health";
  assert.throws(() => validateConfig(invalid), /URL HTTPS/);

  invalid.monitors[0].url = "https://example.com/health";
  invalid.site.colors.operational = "red; background: red";
  assert.throws(() => validateConfig(invalid), /hexadecimal/);

  invalid.site.colors.operational = "#123456";
  invalid.monitoring.refreshMs = 0;
  assert.throws(() => validateConfig(invalid), /refreshMs/);

  invalid.monitoring.refreshMs = 30000;
  invalid.notifications = {
    enabled: true,
    url: "https://notify.example/telegram",
    message: "{{monitor.unknown}}"
  };
  assert.throws(() => validateConfig(invalid), /Variable de notificación/);
});

test("Telegram relay notifies monitor status transitions with configured template", async t => {
  const originalConfig = structuredClone(config);
  let notifyingWorker;
  try {
    Object.assign(config, structuredClone(fixture));
    config.notifications = {
      enabled: true,
      url: "https://notify.example/v1/alerts/telegram",
      message: "{{monitor.name}}: {{previousStatus}} -> {{monitor.status}} ({{monitor.httpStatus}})"
    };
    ({ default: notifyingWorker } = await import("../src/index.js?notifications"));
  } finally {
    Object.assign(config, originalConfig);
  }

  const app = setup(t, {}, notifyingWorker);
  const env = { token_notification_service: "test-token" };
  await app.cron(env);
  assert.equal(app.calls.notifications.length, 0, "initial status is not a transition");

  app.outcomes.set("finance.example", 503);
  await app.cron(env);
  assert.equal(app.calls.notifications.length, 1);
  const notification = app.calls.notifications[0];
  assert.equal(notification.method, "POST");
  assert.equal(notification.headers.Authorization, "Bearer test-token");
  assert.deepEqual(JSON.parse(notification.body), {
    message: "Finance: operational -> outage (503)"
  });

  app.outcomes.clear();
  await app.cron(env);
  assert.equal(app.calls.notifications.length, 2);
  assert.deepEqual(JSON.parse(app.calls.notifications[1].body), {
    message: "Finance: outage -> operational (200)"
  });
});

test("page customization is escaped and reflected in the rendered page", async () => {
  const settings = structuredClone(fixture);
  settings.site.title = '<script>alert("x")</script>';
  settings.site.companyName = "Empresa & socios";
  settings.site.logoUrl = 'https://assets.example/logo.svg?name="logo"';
  settings.site.faviconUrl = "https://assets.example/favicon.ico";
  settings.site.theme = "auto";
  settings.site.colors.operational = "#123456";
  settings.site.showHistory = false;
  settings.monitoring.liveCheckOnEntry = false;
  settings.monitoring.refreshMs = 15000;
  const html = renderPage(settings);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /Empresa &amp; socios/);
  assert.match(html, /name=&quot;logo&quot;/);
  assert.match(html, /data-theme="auto"/);
  assert.match(html, /--green-base: #123456/);
  assert.match(html, /data-show-history="false"/);
  assert.match(html, /let needsEntryCheck = false/);
  assert.match(html, /setInterval\(loadStatus, 15000\)/);
});

test("configured disabled monitors are not checked and image origins are allowed", async t => {
  const original = { site: config.site, monitoring: config.monitoring, monitors: config.monitors };
  let customizedWorker;
  try {
    config.site = { ...fixture.site, logoUrl: "https://assets.example/logo.svg" };
    config.monitoring = { ...fixture.monitoring, timeoutMs: 20 };
    config.monitors = fixture.monitors.map((monitor, index) =>
      index === 1 ? { ...monitor, enabled: false } : monitor
    );
    ({ default: customizedWorker } = await import("../src/index.js?custom-config"));
  } finally {
    Object.assign(config, original);
  }
  const app = setup(t, {}, customizedWorker);
  app.outcomes.set("finance.example", ({ signal }) => new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("timeout signal did not fire")), 1000);
    signal.addEventListener("abort", () => {
      clearTimeout(guard);
      reject(signal.reason);
    }, { once: true });
  }));
  await app.cron();
  assert.equal(app.calls.checks, 3);
  assert.equal(app.values.get("status:latest").services[0].status, "unknown");
  assert.equal(app.values.get("status:latest").services[0].error, "Request timeout");
  assert.equal((await app.request()).body.services.length, 3);

  const response = await customizedWorker.fetch(
    new Request("https://status.example/"), {}, { waitUntil() {} }
  );
  assert.match(response.headers.get("Content-Security-Policy"), /img-src 'self' data: https:\/\/assets\.example;/);
  assert.match(await response.text(), /https:\/\/assets\.example\/logo\.svg/);
});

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
  app.outcomes.set("finance.example", 503);
  app.outcomes.set("monitor.example", new DOMException("timeout", "TimeoutError"));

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
  app.outcomes.set("finance.example", 503);
  app.outcomes.set("monitor.example", new DOMException("timeout", "TimeoutError"));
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
  app.outcomes.set("finance.example", ({ signal }) => new Promise((resolve, reject) => {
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
    "finance.example", "monitor.example",
    "backups.example", "vault.example"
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
  app.outcomes.set("finance.example", 503);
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
