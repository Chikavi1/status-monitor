import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import config from "../src/config.js";
import example from "../src/config.example.js";
import { validateConfig } from "../src/config-validation.js";
import { database } from "./helpers/d1.mjs";

const fixture = structuredClone(example);
fixture.monitors = [
  { id: "api", name: "API", description: "Primary", url: "https://api.example/health", intervalSeconds: 60 },
  { id: "web", name: "Web", description: "Secondary", url: "https://web.example/ready", intervalSeconds: 120 }
];
fixture.monitoring.confirmationDelayMs = 0;
const original = structuredClone(config);
Object.assign(config, structuredClone(fixture));
const { default: worker, renderPage } = await import("../src/index.js");
Object.assign(config, original);

function setup(t) {
  const db = database();
  const cache = new Map();
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const originalNow = Date.now;
  let now = Math.floor(originalNow() / 60000) * 60000;
  let http = 200;
  let checks = 0;
  Date.now = () => now;
  globalThis.fetch = async () => { checks++; return new Response(null, { status: http }); };
  globalThis.caches = { default: {
    async match(key) { return cache.get(key.url)?.clone(); },
    async put(key, value) { cache.set(key.url, value.clone()); }
  } };
  t.after(() => {
    db.sqlite.close(); Date.now = originalNow;
    globalThis.fetch = originalFetch; globalThis.caches = originalCaches;
  });
  return {
    db, cache, get checks() { return checks; },
    tick(ms = 60000) { now += ms; },
    outcome(status) { http = status; },
    async cron() {
      const pending = [];
      await worker.scheduled({}, { STATUS_DB: db }, { waitUntil: p => pending.push(p) });
      await Promise.all(pending);
    },
    async request(path = "/api/status") {
      return worker.fetch(new Request(`https://status.example${path}`), { STATUS_DB: db }, {});
    }
  };
}

test("configuration supports old settings and rejects invalid schedules and health policies", () => {
  assert.doesNotThrow(() => validateConfig(structuredClone(example)));
  assert.doesNotThrow(() => validateConfig(structuredClone(config)));
  for (const change of [
    c => { c.monitors[1].id = "api"; },
    c => { c.monitors[0].intervalSeconds = 30; },
    c => { c.monitors[0].intervalSeconds = 90; },
    c => { c.monitors[0].timeoutMs = 6000; },
    c => { c.monitors[0].expectedStatuses = [302]; },
    c => { c.monitors[0].expectedBody = { path: "ok" }; },
    c => { c.monitoring.concurrency = 8; },
    c => { c.monitoring.maxHealthRequests = 45; },
    c => { c.monitors[0].url = "http://example.com"; },
    c => { c.site.colors.operational = "red;"; },
    c => { c.notifications.message = "{{unsupported}}"; },
    c => { c.notifications.timeZone = "Mars/Olympus"; },
    c => { c.notifications.timeZone = ""; },
    c => { c.notifications.timeZone = null; },
    c => { c.notifications.actions = "button"; },
    c => { c.notifications.actions = [{ label: " ", url: "https://example.com/" }]; },
    c => { c.notifications.actions = [{ label: "Open", url: "http://example.com/" }]; },
    c => { c.notifications.actions = [{ label: "Open", url: "https://user:pass@example.com/" }]; }
  ]) {
    const invalid = structuredClone(fixture);
    change(invalid);
    assert.throws(() => validateConfig(invalid));
  }
  const legacy = structuredClone(fixture);
  legacy.monitoring.liveCheckOnEntry = true;
  assert.equal(validateConfig(legacy).monitoring.liveCheckOnEntry, false);
});

test("public and legacy check URLs only read persisted data, with bounded cache freshness", async t => {
  const app = setup(t);
  await app.cron();
  assert.equal(app.checks, 2);
  app.outcome(503);
  const first = await app.request("/api/status?check=1");
  assert.equal(first.status, 200);
  assert.equal((await first.json()).status, "operational");
  await app.request("/");
  await app.request("/api/status");
  assert.equal(app.checks, 2);
  app.tick();
  await app.cron();
  const next = await (await app.request()).json();
  assert.equal(next.services[0].status, "outage");
  assert.equal(next.services[1].status, "operational");
  assert.ok(next.services[0].lastIncidentAt);
  assert.ok(next.services[0].lastSuccessfulCheck);
  assert.equal(next.history.services.api.reduce((total, bucket) => total + bucket.checks, 0), 2);
  assert.ok(next.updatedAt > (await (await app.request()).json()).services[1].lastChecked);
  assert.equal(JSON.stringify(next).includes("api.example"), false, "private health URLs stay private");
});

test("stale and unavailable storage are not presented as confirmed service outages", async t => {
  const app = setup(t);
  await app.cron();
  await app.request();
  app.tick(300000);
  const stale = await (await app.request()).json();
  assert.equal(stale.status, "unknown");
  assert.equal(stale.services[0].state, "UNKNOWN");
  app.db.fail = true;
  app.cache.clear();
  const unavailable = await app.request();
  assert.equal(unavailable.status, 503);
  const body = await unavailable.json();
  assert.equal(body.summary.down, 0);
  assert.equal(body.summary.unknown, 2);
});

test("external readiness bypasses public cache and reports missing completed cycles", async t => {
  const app = setup(t);
  assert.equal((await app.request("/api/health")).status, 503);
  await app.cron();
  assert.equal((await app.request("/api/health")).status, 200);
  app.tick(121000);
  assert.equal((await app.request("/api/health")).status, 503);
});

test("last check remains visible separately from completion of the full monitoring cycle", async t => {
  const app = setup(t);
  await app.cron();
  app.db.sqlite.exec("UPDATE monitor_runtime SET last_completed=NULL");
  const body = await (await app.request()).json();
  assert.equal(body.updatedAt, body.services[0].lastChecked);
  assert.equal(body.lastRunCompletedAt, null);
  assert.equal((await app.request("/api/health")).status, 503);
});

test("hourly history cache generations neither lose nor double-count flushed observations", async t => {
  const app = setup(t);
  await app.cron();
  await app.request();
  for (let total = 2; total <= 3; total++) {
    app.tick(3600000);
    await app.cron();
    const body = await (await app.request()).json();
    assert.equal(body.history.services.api.reduce((n, b) => n + b.checks, 0), total);
    app.tick(11000);
    const cachedHistory = await (await app.request()).json();
    assert.equal(cachedHistory.history.services.api.reduce((n, b) => n + b.checks, 0), total);
  }
});

test("branding stays escaped and dashboard no longer pins live checks", () => {
  const value = structuredClone(fixture);
  value.site.title = '<script>alert("x")</script>';
  value.site.companyName = "Empresa & socios";
  value.site.theme = "auto";
  value.site.logoUrl = 'https://assets.example/logo.svg?name="logo"';
  value.site.colors.operational = "#123456";
  value.monitoring.refreshMs = 15000;
  const html = renderPage(value);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(html, /Empresa &amp; socios/);
  assert.match(html, /data-theme="auto"/);
  assert.match(html, /--green-base: #123456/);
  assert.match(html, /setInterval\(loadStatus, 15000\)/);
  assert.doesNotMatch(html, /check=1|liveStatus|needsEntryCheck/);
  assert.doesNotMatch(html, /Comprobado |Datos desactualizados|Último incidente:|Sin incidentes registrados/);
});

test("dashboard replaces older results with recovery and clears obsolete cards on read errors", async () => {
  const html = renderPage(structuredClone(fixture));
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const fragment = script.slice(script.indexOf("let isLoading"), script.lastIndexOf("loadStatus();"));
  const rendered = [];
  let cleared = 0;
  let fail = false;
  let state = "outage";
  const elements = new Map();
  const context = {
    fetch: async () => ({ ok: !fail, json: async () => ({ status: state }) }),
    render: data => rendered.push(data.status),
    servicesContainer: { replaceChildren() { cleared++; } },
    document: { querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, {});
      return elements.get(selector);
    } }
  };
  vm.createContext(context);
  vm.runInContext(fragment, context);
  await context.loadStatus();
  state = "operational";
  await context.loadStatus();
  fail = true;
  await context.loadStatus();
  assert.deepEqual(rendered, ["outage", "operational"]);
  assert.equal(cleared, 1);
});
