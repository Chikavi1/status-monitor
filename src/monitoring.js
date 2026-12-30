import { advance, fingerprint, publicStatus } from "./monitor-state.js";
import { createStore } from "./state-store.js";
import { readNotification, storeNotification } from "./notification-payload.js";

export const metricsFor = type => ({
  invocations: 1, type, httpSubrequests: 0, healthRequests: 0, confirmations: 0,
  healthFailures: 0, healthUnknown: 0, slowResponses: 0,
  notifications: 0, notificationErrors: 0, retries: 0, errors: 0, kvOperations: 0,
  d1Reads: 0, d1Writes: 0, d1Calls: 0, d1Statements: 0, d1Retries: 0, d1DurationMs: 0,
  cpuMs: null, cpuSource: "Cloudflare Workers Analytics"
});

export function log(level, event, details = {}) {
  console[level](JSON.stringify({ event, ...details }));
}

export async function pool(items, concurrency, fn) {
  let next = 0;
  const results = [];
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  const failure = workers.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  return results;
}

async function discard(response) {
  if (response.body && !response.bodyUsed) {
    try { await response.body.cancel(); }
    catch { log("error", "response_cancel_failed"); }
  }
}

async function readiness(response, expected) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) return false;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    let value;
    try { value = JSON.parse(text); }
    catch { return false; }
    for (const part of expected.path.split(".")) {
      value = value && typeof value === "object" && Object.hasOwn(value, part) ? value[part] : undefined;
    }
    return value === expected.value;
  } finally {
    try { await reader.cancel(); }
    catch { log("error", "response_cancel_failed"); }
    reader.releaseLock();
  }
}

export async function probe(monitor, metrics) {
  const started = Date.now();
  metrics.httpSubrequests++;
  metrics.healthRequests++;
  let response;
  try {
    response = await fetch(monitor.url, {
      method: "GET", headers: { "User-Agent": "StatusMonitor/2.0", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(monitor.timeoutMs), redirect: "manual", cache: "no-store"
    });
    const accepted = monitor.expectedStatuses
      ? monitor.expectedStatuses.includes(response.status) : response.ok;
    const bodyValid = !monitor.expectedBody || await readiness(response, monitor.expectedBody);
    const latency = Date.now() - started;
    const kind = !accepted || !bodyValid ? "failure"
      : monitor.degradedAfterMs && latency > monitor.degradedAfterMs ? "slow" : "healthy";
    if (kind === "failure") {
      metrics.healthFailures++;
      log("error", "health_observation_failed", { monitorId: monitor.id, httpStatus: response.status, latency });
    }
    if (kind === "slow") metrics.slowResponses++;
    return {
      kind,
      httpStatus: response.status, latency, checkedAt: Date.now(),
      error: !accepted ? "Unexpected HTTP status" : !bodyValid ? "Invalid readiness response" : null
    };
  } catch (error) {
    metrics.healthUnknown++;
    log("error", "health_observation_unknown", {
      monitorId: monitor.id, reason: ["TimeoutError", "AbortError"].includes(error?.name) ? "timeout" : "network"
    });
    return {
      kind: "unknown", httpStatus: null, latency: Date.now() - started, checkedAt: Date.now(),
      error: ["TimeoutError", "AbortError"].includes(error?.name) ? "Request timeout" : "Connection failed"
    };
  } finally {
    if (response) await discard(response);
  }
}

function messageFor(settings, monitor, plan) {
  const s = plan.state;
  const notificationDate = new Intl.DateTimeFormat("es-MX", {
    timeZone: settings.timeZone ?? "UTC", day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    timeZoneName: "short"
  });
  const values = {
    previousStatus: publicStatus(plan.transition.from_state),
    "event.id": plan.transition.id,
    "monitor.id": monitor.id, "monitor.name": monitor.name,
    "monitor.description": monitor.description, "monitor.url": monitor.url,
    "monitor.state": s.state, "monitor.status": publicStatus(s.state),
    "monitor.httpStatus": s.http_status ?? "N/D", "monitor.responseTime": s.latency ?? "N/D",
    "monitor.error": s.error || "N/D", "monitor.lastChecked": notificationDate.format(s.last_checked),
    "incident.startedAt": plan.incident ? notificationDate.format(plan.incident.started_at) : "N/D",
    "incident.durationSeconds": plan.incident
      ? Math.max(0, Math.floor(((plan.incident.ended_at ?? s.last_checked) - plan.incident.started_at) / 1000)) : 0
  };
  return settings.message.replace(/{{\s*([^{}]+?)\s*}}/g, (_, key) => values[key] ?? "");
}

export async function deliver(store, config, env, owner, metrics) {
  if (!config.notifications?.enabled) return;
  const events = await store.pending(Date.now());
  await pool(events, 2, async ({ event_id }) => {
    const event = await store.claim(event_id, owner, Date.now());
    if (!event) return;
    const payload = readNotification(event.message);
    let error = null;
    let retryable = true;
    let retryAfter = 0;
    const token = env.token_notification_service;
    if (typeof token !== "string" || !token || token.trim() !== token ||
        /^["']|["']$/.test(token) || /\s/.test(token)) {
      error = "Missing or invalid notification credential";
      retryable = false;
    } else {
      metrics.httpSubrequests++;
      metrics.notifications++;
      if (event.attempts) metrics.retries++;
      let response;
      try {
        response = await fetch(config.notifications.url, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
            "Idempotency-Key": event.event_id },
          body: JSON.stringify(payload)
        });
        if (!response.ok) {
          error = `Notification HTTP ${response.status}`;
          retryable = response.status === 408 || response.status === 429 || response.status >= 500;
          const header = response.headers.get("Retry-After");
          const seconds = Number(header);
          retryAfter = header ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now()) : 0;
        }
      } catch {
        error = "Notification network error or timeout";
      } finally {
        if (response) await discard(response);
      }
    }
    const attempts = event.attempts + 1;
    const now = Date.now();
    await store.delivery(event.event_id, owner, {
      finished: error ? null : now,
      dead: error && (!retryable || attempts >= 6) ? 1 : 0,
      next: now + Math.min(86400000, Math.max(
        60000 * 2 ** Math.min(attempts - 1, 5) + Math.floor(Math.random() * 10000),
        Number.isFinite(retryAfter) ? retryAfter : 0
      )),
      error
    });
    if (error) metrics.notificationErrors++;
    log(error ? "error" : "log", error ? "notification_failed" : "notification_sent", {
      eventId: event.event_id, attempt: attempts, ...(error ? { error } : {})
    });
  });
}

export async function runMonitoring(config, env, controller = {}) {
  const metrics = metricsFor("scheduled");
  const started = Date.now();
  const owner = crypto.randomUUID();
  metrics.runId = owner;
  let acquired = false;
  let completed = null;
  let store;
  try {
    store = createStore(env.STATUS_DB, metrics);
    const scheduled = controller.scheduledTime ?? started;
    const slot = Math.floor(scheduled / 60000);
    const lease = await store.acquire(owner, slot, started);
    if (!lease) {
      log("log", "monitoring_skipped", { reason: "duplicate_slot_or_active_lease" });
      return;
    }
    acquired = true;
    const previous = new Map((await store.states()).map(s => [s.id, s]));
    const monitors = config.monitors.filter(m => m.enabled !== false);
    const activeIds = new Set(monitors.map(m => m.id));
    const retired = [...previous.values()].filter(s => !activeIds.has(s.id) && s.fingerprint !== "");
    const due = monitors.filter(m => !previous.has(m.id) ||
      previous.get(m.id).fingerprint !== fingerprint(m) ||
      slot - previous.get(m.id).last_scheduled_slot >= m.intervalSeconds / 60)
      .sort((a, b) => (previous.get(a.id)?.last_checked ?? 0) - (previous.get(b.id)?.last_checked ?? 0));
    const selected = due.slice(0, Math.floor(config.monitoring.maxHealthRequests / 2));
    if (selected.length < due.length) {
      log("error", "check_budget_exhausted", { deferred: due.length - selected.length });
      metrics.errors++;
    }
    const plans = await pool(selected, config.monitoring.concurrency, async monitor => {
      const prior = previous.get(monitor.id);
      const observations = [await probe(monitor, metrics)];
      const reset = prior?.fingerprint !== fingerprint(monitor);
      if (["failure", "unknown"].includes(observations[0].kind) &&
          (reset || ["UP", "UNKNOWN", "DEGRADED"].includes(prior.state)) &&
          (reset || !prior.failures)) {
        await new Promise(resolve => setTimeout(resolve, config.monitoring.confirmationDelayMs));
        metrics.confirmations++;
        observations.push(await probe(monitor, metrics));
      }
      const plan = advance(prior, monitor, observations, config.monitoring);
      plan.state.last_scheduled_slot = slot;
      if (plan.notify && config.notifications?.enabled) {
        plan.message = messageFor(config.notifications, monitor, plan);
        if (!plan.message.trim()) throw new Error(`Notification template rendered empty for ${monitor.id}`);
        plan.message = storeNotification(plan.message, config.notifications.actions);
      }
      return plan;
    });
    const prune = lease.last_pruned_hour < Math.floor(started / 3600000);
    await store.commit(owner, plans, Date.now(), prune, retired);
    await deliver(store, config, env, owner, metrics);
    if (Date.now() - started > 105000) throw new Error("Monitoring cycle exceeded its execution budget");
    if (metrics.errors || await store.unhealthy(Date.now())) {
      throw new Error("Monitor has overdue checks or blocked notification deliveries");
    }
    completed = Date.now();
    if (env.MONITOR_HEARTBEAT_URL) {
      let url;
      try { url = new URL(env.MONITOR_HEARTBEAT_URL); }
      catch { throw new Error("Invalid MONITOR_HEARTBEAT_URL"); }
      if (url.protocol !== "https:" || url.username || url.password) {
        throw new Error("Invalid MONITOR_HEARTBEAT_URL");
      }
      metrics.httpSubrequests++;
      let response;
      try {
        response = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`Heartbeat HTTP ${response.status}`);
      } catch {
        throw new Error(response ? `Heartbeat HTTP ${response.status}` : "Heartbeat network error or timeout");
      } finally {
        if (response) await discard(response);
      }
    }
  } catch (error) {
    metrics.errors++;
    log("error", "monitoring_failed", { message: String(error.message) });
    throw error;
  } finally {
    try {
      if (acquired) await store.release(owner, completed);
    } catch (error) {
      metrics.errors++;
      log("error", "monitoring_release_failed", { message: String(error.message) });
      throw error;
    } finally {
      log("log", "monitoring_metrics", { ...metrics, wallMs: Date.now() - started });
    }
  }
}
