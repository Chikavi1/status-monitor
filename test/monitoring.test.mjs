import assert from "node:assert/strict";
import test from "node:test";
import { database } from "./helpers/d1.mjs";
import { createStore } from "../src/state-store.js";
import { metricsFor, runMonitoring, probe } from "../src/monitoring.js";
import { advance } from "../src/monitor-state.js";
import { validateConfig } from "../src/config-validation.js";
import example from "../src/config.example.js";

const monitor = { id: "api", name: "API", description: "", url: "https://api.example/health",
  timeoutMs: 50, intervalSeconds: 60 };
const settings = { failureThreshold: 2, recoveryThreshold: 2 };
const observation = (kind, checkedAt = Date.now()) => ({
  kind, checkedAt, httpStatus: kind === "failure" ? 503 : kind === "unknown" ? null : 200,
  latency: 1, error: kind === "unknown" ? "Connection failed" : null
});

function fixture(t, initialTime = Date.now()) {
  const db = database();
  const config = validateConfig(structuredClone(example));
  config.monitors = [monitor];
  config.monitoring.confirmationDelayMs = 0;
  config.notifications = { enabled: true, url: "https://notify.example/send",
    message: "{{monitor.state}} {{event.id}} {{incident.durationSeconds}}" };
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let now = Math.floor(initialTime / 60000) * 60000;
  let health = 200;
  let relay = 201;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: String(url).includes("notify") ? relay : health });
  };
  Date.now = () => now;
  t.after(() => { db.sqlite.close(); globalThis.fetch = originalFetch; Date.now = originalNow; });
  return {
    db, config, calls,
    health(value) { health = value; }, relay(value) { relay = value; },
    tick(ms = 60000) { now += ms; },
    run() { return runMonitoring(config, { STATUS_DB: db, token_notification_service: "test-token" }); },
    row() { return db.sqlite.prepare("SELECT * FROM monitor_state WHERE id='api'").get(); },
    outbox() { return db.sqlite.prepare("SELECT * FROM notification_outbox ORDER BY created_at").all(); }
  };
}

test("failure confirmation, recovery and flapping remain one incident", () => {
  const up = advance(null, monitor, [observation("healthy", 100)], settings);
  const transient = advance(up.state, monitor, [observation("failure", 200), observation("healthy", 210)], settings);
  assert.equal(transient.state.state, "UP");
  assert.equal(transient.notify, false);
  const down = advance(up.state, monitor, [observation("unknown", 200), observation("unknown", 210)], settings);
  assert.equal(down.state.state, "DOWN");
  assert.equal(down.notify, true);
  const independentProject = advance(up.state, monitor,
    [observation("unknown", 200), observation("unknown", 210)], settings);
  assert.notEqual(independentProject.transition.id, down.transition.id,
    "projects sharing a relay must not reuse idempotency keys for the same monitor name");
  const prior = { ...down.state, incident_started: 200, incident_peak: "DOWN" };
  const recovering = advance(prior, monitor, [observation("healthy", 300)], settings);
  assert.equal(recovering.state.state, "RECOVERING");
  assert.equal(recovering.notify, false);
  const relapse = advance({ ...recovering.state, incident_started: 200, incident_peak: "DOWN" },
    monitor, [observation("failure", 400), observation("failure", 410)], settings);
  assert.equal(relapse.notify, false);
  const recovered = advance({ ...recovering.state, incident_started: 200, incident_peak: "DOWN" },
    monitor, [observation("healthy", 400)], settings);
  assert.equal(recovered.state.state, "UP");
  assert.equal(recovered.incident.ended_at, 400);
  assert.equal(recovered.notify, true);
});

test("D1 fences expired owners and atomically stores state, incident and notification", async t => {
  const db = database();
  t.after(() => db.sqlite.close());
  const store = createStore(db, metricsFor("test"));
  await store.acquire("old", 1, 0);
  await store.acquire("new", 2, 120001);
  const plan = advance(null, monitor, [observation("failure", 120002), observation("failure", 120003)], settings);
  plan.message = "down";
  await assert.rejects(store.commit("old", [plan], 120004, false), /CHECK/);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM monitor_state").get().n, 0);
  await store.commit("new", [plan], 120004, false);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM notification_outbox").get().n, 1);
  await assert.rejects(store.commit("new", [plan], 120005, false), /CHECK/);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM notification_outbox").get().n, 1);
});

test("relay failure survives unchanged checks and retries the same event id", async t => {
  const app = fixture(t);
  const actions = [
    { label: "Ver alerta", url: "https://example.com/alerts/123" },
    { label: "Runbook", url: "https://example.com/runbook" }
  ];
  app.config.notifications.actions = structuredClone(actions);
  await app.run();
  app.tick();
  app.health(503);
  app.relay(503);
  await app.run();
  assert.equal(app.row().state, "DOWN");
  assert.equal(app.outbox()[0].finished_at, null);
  app.config.notifications.actions[0].url = "https://changed.example/";
  app.tick(120000);
  app.relay(201);
  await app.run();
  assert.ok(app.outbox()[0].finished_at);
  const sends = app.calls.filter(c => c.url.includes("notify"));
  assert.equal(sends.length, 2);
  const firstPayload = JSON.parse(sends[0].options.body);
  assert.match(firstPayload.message, /^DOWN api:/);
  assert.deepEqual(firstPayload.actions, actions);
  assert.deepEqual(JSON.parse(sends[1].options.body), firstPayload);
  assert.equal(sends[0].options.headers["Idempotency-Key"], sends[1].options.headers["Idempotency-Key"]);
  app.tick();
  await app.run();
  assert.equal(app.calls.filter(c => c.url.includes("notify")).length, 2);
});

test("notification dates are readable and explicitly identify UTC", async t => {
  const app = fixture(t, Date.UTC(2026, 11, 30, 17, 0));
  app.config.notifications.message = "Incidente: {{incident.startedAt}}\nComprobado: {{monitor.lastChecked}}";
  await app.run();
  app.tick();
  app.health(503);
  await app.run();
  const request = app.calls.find(call => call.url.includes("notify"));
  assert.equal(JSON.parse(request.options.body).message,
    "Incidente: 30/12/2026, 17:01:00 UTC\nComprobado: 30/12/2026, 17:01:00 UTC");
});

test("notification dates use the configured time zone, including date boundaries", async t => {
  const app = fixture(t, Date.UTC(2026, 0, 1, 1, 59));
  app.config.notifications.timeZone = "America/Mexico_City";
  app.config.notifications.message = "Incidente: {{incident.startedAt}}\nComprobado: {{monitor.lastChecked}}";
  await app.run();
  app.tick();
  app.health(503);
  await app.run();
  const request = app.calls.find(call => call.url.includes("notify"));
  assert.equal(JSON.parse(request.options.body).message,
    "Incidente: 31/12/2025, 20:00:00 GMT-6\nComprobado: 31/12/2025, 20:00:00 GMT-6");
});

test("pending notifications created before buttons keep their original message format", async t => {
  const app = fixture(t);
  await app.run();
  app.tick();
  app.health(503);
  app.relay(503);
  await app.run();
  const originalMessage = app.outbox()[0].message;
  app.config.notifications.actions = [{ label: "Ver estado", url: "https://example.com/" }];
  app.relay(201);
  app.tick(120000);
  await app.run();
  const sends = app.calls.filter(call => call.url.includes("notify"));
  assert.deepEqual(JSON.parse(sends[1].options.body), { message: originalMessage });
});

test("concurrent cron invocations and repeated slots perform checks once", async t => {
  const app = fixture(t);
  await Promise.all([app.run(), app.run()]);
  assert.equal(app.calls.length, 1);
  await app.run();
  assert.equal(app.calls.length, 1);
  app.tick();
  app.health(503);
  await Promise.all([app.run(), app.run()]);
  assert.equal(app.outbox().length, 1);
  assert.equal(app.calls.filter(c => c.url.includes("notify")).length, 1);
});

test("storage outage never produces service incidents or notifications", async t => {
  const app = fixture(t);
  await app.run();
  app.tick();
  app.db.fail = true;
  await assert.rejects(app.run(), /D1 unavailable/);
  app.db.fail = false;
  assert.equal(app.row().state, "UP");
  assert.equal(app.outbox().length, 0);
});

test("a failed state write rolls back its incident and outbox and can recover next cycle", async t => {
  const app = fixture(t);
  await app.run();
  app.tick();
  app.health(503);
  app.db.sqlite.exec(`CREATE TRIGGER reject_write BEFORE UPDATE ON monitor_state
    BEGIN SELECT RAISE(ABORT, 'storage write failed'); END;`);
  await assert.rejects(app.run(), /storage write failed/);
  assert.equal(app.row().state, "UP");
  assert.equal(app.db.sqlite.prepare("SELECT count(*) AS n FROM incidents").get().n, 0);
  assert.equal(app.outbox().length, 0);
  app.db.sqlite.exec("DROP TRIGGER reject_write");
  app.tick();
  await app.run();
  assert.equal(app.row().state, "DOWN");
  assert.ok(app.outbox()[0].finished_at);
});

test("per-monitor intervals persist fresh last checked timestamps only when due", async t => {
  const app = fixture(t);
  app.config.monitors = [{ ...monitor, intervalSeconds: 300 }];
  await app.run();
  const first = app.row().last_checked;
  app.tick();
  await app.run();
  assert.equal(app.row().last_checked, first);
  app.tick(240000);
  await app.run();
  assert.ok(app.row().last_checked > first);
  assert.equal(app.calls.length, 2);
});

test("probe duration does not accidentally turn a one-minute interval into two minutes", async t => {
  const app = fixture(t);
  let probes = 0;
  globalThis.fetch = async () => {
    probes++;
    app.tick(50);
    return new Response(null, { status: 200 });
  };
  await app.run();
  app.tick(59950);
  await app.run();
  assert.equal(probes, 2);
});

test("slow responses require confirmation and configuration labels do not reset incidents", () => {
  const up = advance(null, monitor, [observation("healthy", 100)], settings);
  const first = advance(up.state, monitor, [observation("slow", 200)], settings);
  assert.equal(first.state.state, "UP");
  const degraded = advance(first.state, { ...monitor, name: "Renamed" }, [observation("slow", 300)], settings);
  assert.equal(degraded.state.state, "DEGRADED");
  assert.equal(degraded.notify, true);
  assert.equal(degraded.state.bucket_operational, degraded.state.bucket_checks,
    "a slow but ready service is still available");
  const prior = { ...degraded.state, incident_started: 200, incident_peak: "DEGRADED" };
  const changed = advance(prior, { ...monitor, url: "https://new.example/ready" },
    [observation("healthy", 400)], settings);
  assert.equal(changed.resetIncident, degraded.incident.id);
  assert.equal(changed.state.state, "UP");
  assert.equal(changed.notify, false);
});

test("readiness validates bounded JSON and rejects redirects without following them", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let options;
  const m = { ...monitor, expectedBody: { path: "database.ready", value: true } };
  globalThis.fetch = async (_, value) => {
    options = value;
    return Response.json({ database: { ready: false } });
  };
  assert.equal((await probe(m, metricsFor("test"))).kind, "failure");
  assert.equal(options.redirect, "manual");
  assert.equal(options.cache, "no-store");
  globalThis.fetch = async () => Response.json({ database: { ready: true } });
  assert.equal((await probe(m, metricsFor("test"))).kind, "healthy");
  globalThis.fetch = async () => new Response(" ".repeat(8193));
  assert.equal((await probe(m, metricsFor("test"))).kind, "failure");
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example" } });
  assert.equal((await probe(monitor, metricsFor("test"))).kind, "failure");
});

test("health timeouts are unknown observations until confirmed", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (_, { signal }) => new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("Signal did not abort")), 1000);
    signal.addEventListener("abort", () => {
      clearTimeout(guard);
      reject(signal.reason);
    }, { once: true });
  });
  const result = await probe({ ...monitor, timeoutMs: 5 }, metricsFor("test"));
  assert.equal(result.kind, "unknown");
  assert.equal(result.error, "Request timeout");
});

test("subrequest budgets and concurrency stay bounded and expose deferred checks", async t => {
  const app = fixture(t);
  app.config.monitors = Array.from({ length: 10 }, (_, i) => ({ ...monitor, id: `m${i}` }));
  app.config.monitoring.maxHealthRequests = 8;
  app.config.monitoring.concurrency = 2;
  let active = 0;
  let peak = 0;
  globalThis.fetch = async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return new Response(null, { status: 200 });
  };
  await assert.rejects(app.run(), /overdue checks/);
  assert.equal(peak, 2);
  assert.equal(app.db.sqlite.prepare("SELECT count(*) AS n FROM monitor_state").get().n, 4);
});

test("authentication errors remain visible, block later delivery order and stop supervision pings", async t => {
  const app = fixture(t);
  await app.run();
  app.tick();
  app.health(503);
  app.relay(403);
  await assert.rejects(app.run(), /blocked notification/);
  assert.equal(app.outbox()[0].dead, 1);
  app.health(200);
  app.tick();
  await assert.rejects(app.run(), /blocked notification/);
  app.tick();
  await assert.rejects(app.run(), /blocked notification/);
  assert.equal(app.outbox().length, 2);
  assert.equal(app.calls.filter(c => c.url.includes("notify")).length, 1);
});

test("supervision pings only follow persisted cycles; no heartbeat is invented for services", async t => {
  const app = fixture(t);
  const env = {
    STATUS_DB: app.db, token_notification_service: "test-token",
    MONITOR_HEARTBEAT_URL: "https://watchdog.example/secret-ping"
  };
  await runMonitoring(app.config, env);
  assert.equal(app.calls.filter(c => c.url.includes("watchdog")).length, 1);
  assert.ok(app.db.sqlite.prepare("SELECT last_completed FROM monitor_runtime").get().last_completed);
  app.tick();
  app.db.fail = true;
  await assert.rejects(runMonitoring(app.config, env), /D1 unavailable/);
  assert.equal(app.calls.filter(c => c.url.includes("watchdog")).length, 1);
});

test("disabled monitors close incidents without false recovery and get a new baseline on reenable", async t => {
  const app = fixture(t);
  app.health(503);
  await app.run();
  const incident = app.row().incident_id;
  app.config.monitors = [];
  app.tick();
  await app.run();
  assert.equal(app.row().state, "UNKNOWN");
  assert.equal(app.db.sqlite.prepare("SELECT resolution FROM incidents WHERE id=?").get(incident).resolution, "disabled");
  assert.equal(app.outbox().length, 1, "disabling is not a recovery alert");
  app.config.monitors = [monitor];
  app.tick();
  await app.run();
  assert.notEqual(app.row().incident_id, incident);
  assert.equal(app.outbox().length, 2);
});
