import config from "./config.js";
import { validateConfig } from "./config-validation.js";

const CONFIG = validateConfig(structuredClone(config));
const MONITORS = CONFIG.monitors.filter(monitor => monitor.enabled !== false);
const MONITOR_CONFIG_VERSION = JSON.stringify({
  fetchRouting: "global_fetch_strictly_public",
  monitors: MONITORS.map(({ id, name, description, url }) => [id, name, description, url])
});
const TIMEOUT = CONFIG.monitoring.timeoutMs;
const KV_KEY = "status:latest";
const HISTORY_KEY = "status:history";
const HISTORY_BUCKET_MS = 8 * 60 * 60 * 1000;
const HISTORY_SLOTS = 90;
const CACHE_FRESH_MS = 30 * 1000;
const CACHE_BACKUP_SECONDS = 24 * 60 * 60;
const STATUS_STALE_MS = 75 * 60 * 1000;

async function checkService(service) {
  const started = Date.now();
  try {
    const response = await fetch(service.url, {
      method: "GET",
      headers: { "User-Agent": "StatusMonitor/1.0" },
      signal: AbortSignal.timeout(TIMEOUT),
      redirect: "follow"
    });
    const responseTime = Date.now() - started;
    if (response.body) {
      try {
        await response.body.cancel();
      } catch (error) {
        logEvent("error", "response_cancel_failed", {
          serviceId: service.id, message: String(error?.message || error)
        });
      }
    }
    return {
      id: service.id,
      name: service.name,
      description: service.description,
      status: response.ok ? "operational" : "outage",
      httpStatus: response.status,
      responseTime,
      lastChecked: new Date().toISOString()
    };
  } catch (error) {
    return {
      id: service.id,
      name: service.name,
      description: service.description,
      status: "unknown",
      httpStatus: null,
      responseTime: Date.now() - started,
      error: error?.name === "TimeoutError" || error?.name === "AbortError"
        ? "Request timeout"
        : "Connection failed",
      lastChecked: new Date().toISOString()
    };
  }
}

function logEvent(level, event, details = {}) {
  console[level](JSON.stringify({ event, ...details }));
}

async function checkAllServices(previous) {
  const checks = Promise.allSettled(MONITORS.map(checkService));
  const [results, previousStatus] = await Promise.all([checks, previous]);
  return results.map((result, index) => {
    const monitor = MONITORS[index];
    const prior = previousStatus?.configVersion === MONITOR_CONFIG_VERSION
      ? previousStatus.services.find(service => service.id === monitor.id)
      : null;
    const service = result.status === "fulfilled" ? result.value : {
      id: monitor.id,
      name: monitor.name,
      description: monitor.description,
      status: "unknown",
      httpStatus: null,
      responseTime: null,
      lastChecked: new Date().toISOString(),
      error: "Check failed"
    };
    const lastKnown = service.status === "unknown"
      ? prior?.lastKnown || null
      : {
          status: service.status,
          httpStatus: service.httpStatus,
          responseTime: service.responseTime,
          lastChecked: service.lastChecked
        };
    logEvent(result.status === "rejected" ? "error" : "log", "service_check", {
      serviceId: monitor.id,
      status: service.status,
      httpStatus: service.httpStatus,
      durationMs: service.responseTime,
      ...(service.error ? { error: service.error } : {})
    });
    return {
      ...service,
      lastKnown,
      lastKnownStatus: lastKnown?.status || null,
      lastKnownChecked: lastKnown?.lastChecked || null
    };
  });
}

function normalizeService(service) {
  const status = service.status === "down"
    ? (service.error ? "unknown" : "outage")
    : service.status;
  const lastChecked = service.lastChecked || service.checkedAt || null;
  const lastKnown = service.lastKnown || (status === "unknown"
    ? (service.lastKnownStatus ? {
        status: service.lastKnownStatus,
        httpStatus: null,
        responseTime: null,
        lastChecked: service.lastKnownChecked || null
      } : null)
    : {
        status,
        httpStatus: service.httpStatus,
        responseTime: service.responseTime ?? service.latency ?? null,
        lastChecked
      });
  return {
    ...service,
    status,
    responseTime: service.responseTime ?? service.latency ?? null,
    lastChecked,
    lastKnown,
    lastKnownStatus: lastKnown?.status || null,
    lastKnownChecked: lastKnown?.lastChecked || null
  };
}

async function getPreviousStatus(env) {
  const snapshot = await env.STATUS_KV.get(KV_KEY, { type: "json", cacheTtl: 30 });
  if (!snapshot) {
    const history = await env.STATUS_KV.get(HISTORY_KEY, { type: "json", cacheTtl: 30 });
    if (!history) return null;
    if (!history.services || typeof history.services !== "object") {
      throw new Error("Invalid status history");
    }
    return { services: [], historyData: history };
  }
  if (!Array.isArray(snapshot.services)) throw new Error("Invalid status snapshot");

  const history = snapshot.historyData || await env.STATUS_KV.get(
    HISTORY_KEY, { type: "json", cacheTtl: 30 }
  ) || { services: {} };
  if (!history.services || typeof history.services !== "object") {
    throw new Error("Invalid status history");
  }
  return {
    ...snapshot,
    services: snapshot.services.map(normalizeService),
    historyData: history
  };
}

function hasStatusChanged(previous, services) {
  if (!previous || previous.configVersion !== MONITOR_CONFIG_VERSION) return true;
  if (previous.services.length !== services.length) return true;
  return services.some(service => {
    const prior = previous.services.find(item => item.id === service.id);
    return !prior || prior.status !== service.status ||
      prior.httpStatus !== service.httpStatus || prior.error !== service.error;
  });
}

function recordHistory(history, services, checkedAt) {
  const sampleHour = Math.floor(checkedAt / (60 * 60 * 1000));
  if (
    history.lastSampleHour === sampleHour &&
    history.lastSampleConfigVersion === MONITOR_CONFIG_VERSION
  ) return false;
  if (!services.some(service => service.status !== "unknown")) return false;

  const slot = Math.floor(checkedAt / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
  const oldestSlot = slot - (HISTORY_SLOTS - 1) * HISTORY_BUCKET_MS;

  for (const service of services) {
    const records = (history.services[service.id] || [])
      .filter(record => record.slot >= oldestSlot);
    if (service.status === "unknown") {
      history.services[service.id] = records;
      continue;
    }
    const current = records.find(record => record.slot === slot);

    if (current) {
      current.checks += 1;
      if (service.status === "operational") current.operational += 1;
    } else {
      records.push({
        slot,
        checks: 1,
        operational: service.status === "operational" ? 1 : 0
      });
    }

    history.services[service.id] = records;
  }

  history.lastSampleHour = sampleHour;
  history.lastSampleConfigVersion = MONITOR_CONFIG_VERSION;
  return true;
}

async function saveStatusIfChanged(env, previous, services, checkedAt) {
  const changed = hasStatusChanged(previous, services);
  const history = structuredClone(previous?.historyData || { services: {} });
  const sampled = recordHistory(history, services, checkedAt);
  if (!changed && !sampled && previous?.schemaVersion === 2) {
    logEvent("log", "status_unchanged", { checkedAt: new Date(checkedAt).toISOString() });
    return false;
  }
  const snapshot = {
    schemaVersion: 2,
    configVersion: MONITOR_CONFIG_VERSION,
    updatedAt: new Date(checkedAt).toISOString(),
    services,
    historyData: history
  };
  await env.STATUS_KV.put(KV_KEY, JSON.stringify(snapshot));
  logEvent("log", "status_saved", { changed, sampled, updatedAt: snapshot.updatedAt });
  return true;
}

function renderNotificationMessage(template, service, previousStatus) {
  const values = {
    previousStatus,
    "monitor.id": service.id,
    "monitor.name": service.name,
    "monitor.description": service.description,
    "monitor.url": MONITORS.find(monitor => monitor.id === service.id).url,
    "monitor.status": service.status,
    "monitor.httpStatus": service.httpStatus ?? "N/D",
    "monitor.responseTime": service.responseTime ?? "N/D",
    "monitor.error": service.error || "N/D",
    "monitor.lastChecked": service.lastChecked || "N/D"
  };
  return template.replace(/{{\s*([^{}]+?)\s*}}/g, (_, variable) => values[variable] ?? "");
}

async function notifyStatusChanges(env, previous, services) {
  const settings = CONFIG.notifications;
  if (!settings?.enabled || previous?.configVersion !== MONITOR_CONFIG_VERSION) return;

  const changedServices = services.flatMap(service => {
    const prior = previous.services.find(item => item.id === service.id);
    return prior && prior.status !== service.status
      ? [{ service, previousStatus: prior.status }]
      : [];
  });
  if (!changedServices.length) return;

  const token = env.token_notification_service;
  if (!token) throw new Error("Missing token_notification_service secret");

  await Promise.all(changedServices.map(async ({ service, previousStatus }) => {
    let response;
    try {
      response = await fetch(settings.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          message: renderNotificationMessage(settings.message, service, previousStatus)
        })
      });
    } catch (error) {
      logEvent("error", "notification_failed", {
        serviceId: service.id,
        message: String(error?.message || error)
      });
      throw error;
    }
    if (!response.ok) {
      logEvent("error", "notification_failed", {
        serviceId: service.id,
        httpStatus: response.status
      });
      if (response.body) await response.body.cancel();
      throw new Error(`Notification service returned HTTP ${response.status}`);
    }
    if (response.body) {
      try {
        await response.body.cancel();
      } catch (error) {
        logEvent("error", "notification_response_cancel_failed", {
          serviceId: service.id,
          message: String(error?.message || error)
        });
      }
    }
    logEvent("log", "notification_sent", { serviceId: service.id });
  }));
}

async function refreshStatus(env) {
  try {
    const previous = await getPreviousStatus(env);
    const services = await checkAllServices(previous);
    await saveStatusIfChanged(env, previous, services, Date.now());
    await notifyStatusChanges(env, previous, services);
  } catch (error) {
    logEvent("error", "monitoring_failed", { message: String(error?.message || error) });
    throw error;
  }
}

function getHistory(history) {
  const currentSlot = Math.floor(Date.now() / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
  const slots = Array.from(
    { length: HISTORY_SLOTS },
    (_, index) => currentSlot - (HISTORY_SLOTS - index - 1) * HISTORY_BUCKET_MS
  );
  const byService = {};

  for (const service of MONITORS) {
    const records = new Map(
      (history?.services?.[service.id] || []).map(record => [record.slot, record])
    );
    byService[service.id] = slots.map(slot => {
      const record = records.get(slot);
      return record
        ? { slot, checks: record.checks, operational: record.operational }
        : { slot, checks: 0, operational: 0 };
    });
  }

  return { slots, services: byService };
}

function buildStatusResponse(snapshot, fallback = false) {
  const validConfig = snapshot?.configVersion === MONITOR_CONFIG_VERSION;
  const updatedAt = validConfig ? snapshot.updatedAt : null;
  const updatedMs = Date.parse(updatedAt);
  const stale = !Number.isFinite(updatedMs) || Date.now() - updatedMs > STATUS_STALE_MS;
  const services = MONITORS.map(monitor => {
    const stored = validConfig && snapshot.services.find(item => item.id === monitor.id);
    const service = stored || {
      ...monitor, status: "unknown", httpStatus: null, responseTime: null,
      lastChecked: null, lastKnown: null, lastKnownStatus: null, lastKnownChecked: null
    };
    const { url, ...publicService } = service;
    return {
      ...publicService,
      status: stale ? "unknown" : publicService.status,
      latency: publicService.responseTime,
      checkedAt: publicService.lastChecked
    };
  });
  const operational = services.filter(service => service.status === "operational").length;
  const outages = services.filter(service => service.status === "outage").length;
  const unknown = services.filter(service => service.status === "unknown").length;
  const status = !services.length || unknown === services.length ? "unknown"
    : operational === services.length ? "operational"
      : outages === services.length ? "outage" : "degraded";

  return {
    status,
    lastUpdated: updatedAt,
    updatedAt,
    overallStatus: status === "outage" ? "down" : status,
    summary: { total: services.length, operational, down: outages, unknown },
    services,
    history: getHistory(snapshot?.historyData),
    ...(stale ? { warning: "Status data is unavailable or stale" } : {}),
    ...(fallback ? {
      source: "cache-fallback",
      warning: stale ? "KV unavailable; cached status is stale" : "KV unavailable; showing last cached status"
    } : {})
  };
}

async function getCachedStatus(request, env, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/__status_snapshot_v2", request.url));
  let cached = null;
  try {
    cached = await cache.match(cacheKey);
    if (cached && Date.now() - Number(cached.headers.get("X-Status-Cached-At")) < CACHE_FRESH_MS) {
      return buildStatusResponse(await cached.json());
    }
  } catch (error) {
    logEvent("error", "cache_read_failed", { message: String(error?.message || error) });
    cached = null;
  }
  try {
    const snapshot = await getPreviousStatus(env);
    if (snapshot) {
      const cacheResponse = new Response(JSON.stringify(snapshot), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${CACHE_BACKUP_SECONDS}`,
          "X-Status-Cached-At": String(Date.now())
        }
      });
      ctx.waitUntil(cache.put(cacheKey, cacheResponse).catch(error => {
        logEvent("error", "cache_write_failed", { message: String(error?.message || error) });
      }));
    }
    return buildStatusResponse(snapshot);
  } catch (error) {
    logEvent("error", "status_read_failed", { message: String(error?.message || error) });
    if (cached) {
      try {
        return buildStatusResponse(await cached.json(), true);
      } catch (cacheError) {
        logEvent("error", "cache_decode_failed", { message: String(cacheError?.message || cacheError) });
      }
    }
    throw error;
  }
}

async function checkStatusForVisitor(request, env, ctx) {
  const previousStatus = getCachedStatus(request, env, ctx).catch(error => {
    logEvent("error", "visitor_history_unavailable", { message: String(error?.message || error) });
    return { ...buildStatusResponse(null), historyUnavailable: true };
  });
  const checks = checkAllServices(previousStatus.then(previous => ({
    configVersion: MONITOR_CONFIG_VERSION,
    services: previous.services
  })));
  const [previous, services] = await Promise.all([previousStatus, checks]);
  const result = buildStatusResponse({
    configVersion: MONITOR_CONFIG_VERSION,
    updatedAt: new Date().toISOString(),
    services,
    historyData: { services: {} }
  });
  return {
    ...result,
    history: previous.history,
    source: "live-check",
    ...(previous.historyUnavailable ? { historyUnavailable: true } : {}),
    ...(previous.source === "cache-fallback" ? { historyFromCache: true } : {})
  };
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY"
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS
    }
  });
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

export function renderPage(settings) {
  const { site, monitoring } = validateConfig(settings);
  const logo = site.logoUrl
    ? `<img class="brand-logo" src="${escapeHtml(site.logoUrl)}" alt="">`
    : "";
  const favicon = site.faviconUrl
    ? `<link rel="icon" href="${escapeHtml(site.faviconUrl)}">`
    : "";
  return `<!DOCTYPE html>
  <html lang="es" data-theme="${site.theme}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f5f6f7">
  <title>${escapeHtml(site.title)}</title>
  ${favicon}
<style>
:root {
    color-scheme: light;
    --page: #f5f6f7;
    --surface: #fff;
    --border: #e6e8eb;
    --text: #20242b;
    --muted: #727985;
    --green-base: ${site.colors.operational};
    --red-base: ${site.colors.outage};
    --orange-base: ${site.colors.degraded};
    --green: var(--green-base);
    --red: var(--red-base);
    --orange: var(--orange-base);
}

:root[data-theme="dark"] {
    color-scheme: dark;
    --page: #15181d;
    --surface: #20242b;
    --border: #3a404a;
    --text: #f0f2f5;
    --muted: #b1b8c2;
    --green: color-mix(in srgb, var(--green-base), white 45%);
    --red: color-mix(in srgb, var(--red-base), white 45%);
    --orange: color-mix(in srgb, var(--orange-base), white 45%);
}

@media (prefers-color-scheme: dark) {
  :root[data-theme="auto"] {
    color-scheme: dark;
    --page: #15181d;
    --surface: #20242b;
    --border: #3a404a;
    --text: #f0f2f5;
    --muted: #b1b8c2;
    --green: color-mix(in srgb, var(--green-base), white 45%);
    --red: color-mix(in srgb, var(--red-base), white 45%);
    --orange: color-mix(in srgb, var(--orange-base), white 45%);
  }
}

* { box-sizing: border-box; }

body {
  margin: 0;
    min-height: 100vh;
    background: var(--page);
  color: var(--text);
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
}

.container {
    width: min(100% - 48px, 920px);
    min-height: 100vh;
  margin: 0 auto;
    padding: 0 0 40px;
}

header {
  display: flex;
  align-items: center;
  justify-content: space-between;
    min-height: 72px;
    border-bottom: 1px solid var(--border);
}

.brand {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
    font-size: 14px;
    font-weight: 650;
    letter-spacing: -.2px;
}

.brand-logo {
    max-width: 120px;
    max-height: 36px;
    object-fit: contain;
}

.hero {
    padding: 82px 0 48px;
    text-align: center;
}

  .eyebrow {
    margin: 0 0 16px;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 1.15px;
    text-transform: uppercase;
}

  .hero h2 {
    max-width: 680px;
    margin: 0 auto;
    font-size: clamp(27px, 4vw, 38px);
    font-weight: 620;
    letter-spacing: -1.35px;
    line-height: 1.16;
}

  .hero h2.operational { color: var(--green); }
  .hero h2.degraded { color: var(--orange); }
  .hero h2.down { color: var(--red); }
  .hero h2.unknown { color: var(--muted); }

  .hero p {
    margin: 14px 0 0;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.65;
}

  .overview {
    margin: 0 0 28px;
    color: var(--muted);
    font-size: 12px;
    text-align: center;
}

  .overview strong {
    color: var(--text);
    font-weight: 600;
}

  .service-panel {
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
}

  .panel-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
    padding: 20px 24px;
    border-bottom: 1px solid var(--border);
}

  .panel-heading h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 620;
    letter-spacing: -.15px;
}

  .panel-heading p {
    margin: 5px 0 0;
    color: var(--muted);
    font-size: 11px;
}

  .table-head, .service-top {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 230px;
    align-items: center;
    column-gap: 20px;
}

  .table-head {
    min-height: 38px;
    padding: 0 24px;
    background: var(--page);
    color: var(--muted);
    font-size: 10px;
    font-weight: 600;
    letter-spacing: .35px;
    text-transform: uppercase;
}

  .table-head span:last-child { text-align: right; }

.service-name {
    overflow: hidden;
    font-size: 13px;
    font-weight: 580;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.service-description {
    overflow: hidden;
    margin-top: 4px;
    color: var(--muted);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.service {
  padding: 18px 24px 16px;
  border-top: 1px solid var(--border);
}

.service-info { min-width: 0; }

.service-meta {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 16px;
}

.service-status {
  display: flex;
  align-items: center;
}

.service-history { margin-top: 15px; }

.history-summary, .history-scale {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: var(--muted);
  font-size: 10px;
}

.history-summary strong {
  color: var(--text);
  font-size: 10px;
  font-weight: 550;
  white-space: nowrap;
}

.history-bars {
  display: grid;
  grid-template-columns: repeat(90, minmax(1px, 1fr));
  align-items: stretch;
  gap: 2px;
  height: 17px;
  margin-top: 8px;
}

.check-bar {
  min-width: 0;
  border-radius: 1px;
  background: #e7e9ed;
}

.check-bar.operational { background: var(--green); }
.check-bar.degraded { background: var(--orange); }
.check-bar.down { background: var(--red); }

.history-scale {
  margin-top: 5px;
  font-size: 9px;
}

.latency {
  color: var(--muted);
    font-size: 12px;
  white-space: nowrap;
    text-align: right;
}

.status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 560;
  white-space: nowrap;
    text-align: right;
}

.status::before {
    width: 7px;
    height: 7px;
    flex: 0 0 auto;
    border-radius: 50%;
    background: var(--green);
    content: "";
}

.status.operational { color: var(--green); }
.status.down { color: var(--red); }
.status.down::before { background: var(--red); }
.status.outage { color: var(--red); }
.status.outage::before { background: var(--red); }
.status.degraded { color: var(--orange); }
.status.degraded::before { background: var(--orange); }
.status.unknown { color: var(--muted); }
.status.unknown::before { background: #a4a9b0; }

footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 16px;
    margin-top: 16px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.footer-brand {
  flex-basis: 100%;
  margin-top: 10px;
  color: var(--text);
  font-size: 14px;
  font-weight: 700;
  text-align: center;
}

body[data-show-descriptions="false"] .service-description,
body[data-show-latency="false"] .latency,
body[data-show-history="false"] .service-history,
body[data-show-history="false"] .panel-heading p {
  display: none;
}

  @media (max-width: 600px) {
    .container { width: calc(100% - 32px); }
    header { min-height: 62px; }
    .hero { padding: 66px 0 36px; }
    .panel-heading { padding: 17px 16px; }
    .table-head, .service-top {
      grid-template-columns: minmax(0, 1fr) auto;
      column-gap: 12px;
    }
    .table-head { padding-right: 16px; padding-left: 16px; }
    .service { padding-right: 16px; padding-left: 16px; }
    .service-meta { gap: 10px; }
    .latency { font-size: 10px; }
    .status { font-size: 11px; }
    .history-bars { gap: 1px; height: 14px; }
    footer { flex-direction: column; gap: 3px; }
  }

  @media (max-width: 380px) {
    .container { width: calc(100% - 24px); }
    .hero { padding-top: 54px; }
    .hero h2 { font-size: 27px; }
    .service { padding-right: 12px; padding-left: 12px; }
    .table-head { padding-right: 12px; padding-left: 12px; }
    .service-meta { gap: 7px; }
    .service-name { font-size: 12px; }
    .service-description { font-size: 10px; }
  }

  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition-duration: .01ms !important; }
  }
</style>
</head>
<body data-show-descriptions="${site.showDescriptions}" data-show-latency="${site.showLatency}" data-show-history="${site.showHistory}">
<div class="container">

<header>
  <h1 class="brand">${logo}<span>${escapeHtml(site.title)}</span></h1>
</header>

<section class="hero" id="hero" aria-live="polite">
  <p class="eyebrow">Estado general</p>
  <h2>Cargando estado…</h2>
  <p>Comprobando la disponibilidad de los servicios.</p>
</section>

<p class="overview" id="overview">Esperando la primera comprobación</p>

<section class="service-panel" id="services-section">
  <div class="panel-heading">
    <div>
      <h2>Disponibilidad de los servicios</h2>
      <p>Cada barra resume 8 horas</p>
    </div>
  </div>
  <div class="table-head" aria-hidden="true">
    <span>Servicio</span>
    <span>Estado</span>
  </div>
  <div class="services" id="services"></div>
</section>

<footer>
  <div id="footerTime">Esperando la primera revisión…</div>
  <div>Actualización automática cada ${monitoring.refreshMs / 1000} segundos</div>
  <div class="footer-brand">${escapeHtml(site.companyName)}</div>
</footer>

</div>

<script>
const servicesContainer = document.getElementById("services");

function timeAgo(date) {
  const seconds = Math.max(
    0, Math.floor((Date.now() - new Date(date)) / 1000)
  );

  if (seconds < 60) return "Ahora";
  if (seconds < 3600) return "hace " + Math.floor(seconds / 60) + " min";
  return "hace " + Math.floor(seconds / 3600) + " h";
}

function render(data) {
  const allUp = data.status === "operational";
  const degraded = data.status === "degraded";
  const unknown = data.status === "unknown";

  const title = allUp
    ? "Todos los sistemas funcionan correctamente"
    : degraded
      ? "Algunos servicios presentan incidencias"
      : unknown ? "Estado no disponible" : "Se ha detectado una interrupción";
  const titleState = allUp ? "operational" : degraded ? "degraded" : unknown ? "unknown" : "down";

  const description = allUp
    ? "Todos los servicios están disponibles y funcionando con normalidad."
    : degraded
      ? "Algunos servicios presentan fallos o no se pueden comprobar."
      : unknown ? "No hay información reciente y fiable de los servicios."
        : "Estamos trabajando para restablecer los servicios.";

  document.querySelector("#hero").innerHTML = \`
    <p class="eyebrow">Estado general</p>
    <h2 class="\${titleState}">\${title}</h2>
    <p>\${description}</p>
  \`;

  document.querySelector("#overview").innerHTML =
    "<strong>" + data.summary.operational + " de " + data.summary.total +
    " servicios disponibles</strong> · " + (data.updatedAt
      ? "Última revisión " + timeAgo(data.updatedAt)
      : "Sin revisión registrada");
  if (data.source === "cache-fallback") {
    document.querySelector("#overview").append(" · Mostrando datos en caché");
  }
  if (data.historyUnavailable) {
    document.querySelector("#overview").append(" · Historial no disponible");
  } else if (data.historyFromCache) {
    document.querySelector("#overview").append(" · Historial en caché");
  }

  servicesContainer.replaceChildren();

  for (const service of data.services) {
    const card = document.createElement("article");
    card.className = "service";

    const top = document.createElement("div");
    top.className = "service-top";

    const info = document.createElement("div");
    info.className = "service-info";

    const name = document.createElement("div");
    name.className = "service-name";
    name.textContent = service.name;

    const description = document.createElement("div");
    description.className = "service-description";
    description.textContent = service.description;

    info.append(name, description);

    const latency = document.createElement("span");
    latency.className = "latency";
    latency.textContent = service.responseTime == null ? "—" : service.responseTime + " ms";

    const serviceStatus = document.createElement("div");
    serviceStatus.className = "service-status";

    const status = document.createElement("span");
    status.className = "status " + service.status;
    status.textContent =
      service.status === "operational"
        ? "Operativo"
        : service.status === "degraded"
          ? "Degradado"
          : service.status === "unknown" ? "Desconocido" : "No disponible";

    serviceStatus.append(status);

    const meta = document.createElement("div");
    meta.className = "service-meta";
    meta.append(latency, serviceStatus);

    top.append(info, meta);

    const history = data.history?.services?.[service.id] || [];
    const totalChecks = history.reduce((total, record) => total + record.checks, 0);
    const successfulChecks = history.reduce(
      (total, record) => total + record.operational,
      0
    );
    const historySection = document.createElement("div");
    historySection.className = "service-history";

    const historySummary = document.createElement("div");
    historySummary.className = "history-summary";

    const historyLabel = document.createElement("span");
    historyLabel.textContent = "Últimos 30 días";

    const uptime = document.createElement("strong");
    uptime.textContent = totalChecks
      ? (successfulChecks / totalChecks * 100).toFixed(2) + "% uptime"
      : "Sin datos";

    const bars = document.createElement("div");
    bars.className = "history-bars";
    bars.setAttribute("role", "img");
    bars.setAttribute("aria-label", "Disponibilidad de los últimos 30 días");

    for (const record of history) {
      const bar = document.createElement("span");
      const state = record.checks === 0
        ? "unknown"
        : record.operational === record.checks
          ? "operational"
          : record.operational === 0
            ? "down"
            : "degraded";

      bar.className = "check-bar " + state;
      bar.setAttribute("aria-hidden", "true");
      bar.title = record.checks === 0
        ? new Date(record.slot).toLocaleString("es") + ": sin datos"
        : new Date(record.slot).toLocaleString("es") + ": " +
          (record.operational / record.checks * 100).toFixed(2) + "% uptime";
      bars.append(bar);
    }

    const scale = document.createElement("div");
    scale.className = "history-scale";
    scale.innerHTML = "<span>Hace 30 días</span><span>Ahora</span>";

    historySummary.append(historyLabel, uptime);
    historySection.append(historySummary, bars, scale);
    card.append(top, historySection);
    servicesContainer.append(card);
  }

  document.querySelector("#footerTime").textContent =
    data.updatedAt
      ? "Última revisión: " + new Date(data.updatedAt).toLocaleString("es")
      : "Sin revisión registrada";
}

let isLoading = false;
let hasLoadedStatus = false;
let needsEntryCheck = ${monitoring.liveCheckOnEntry};
let liveStatus = null;

async function loadStatus() {
  if (isLoading) return;
  isLoading = true;

  try {
    const response = await fetch(needsEntryCheck ? "/api/status?check=1" : "/api/status", {
      cache: "no-store"
    });

    if (!response.ok) throw new Error("Status unavailable");

    let data = await response.json();
    if (needsEntryCheck) {
      liveStatus = data;
      needsEntryCheck = false;
    } else if (liveStatus) {
      const liveTime = Date.parse(liveStatus.updatedAt);
      const savedTime = Date.parse(data.updatedAt);
      if (Date.now() - liveTime <= ${STATUS_STALE_MS} &&
          (!Number.isFinite(savedTime) || savedTime <= liveTime)) {
        data = {
          ...liveStatus,
          history: data.history,
          historyUnavailable: false,
          historyFromCache: data.source === "cache-fallback"
        };
      } else {
        liveStatus = null;
      }
    }
    render(data);
    hasLoadedStatus = true;
  } catch (error) {
    document.querySelector("#hero").innerHTML =
      "<p class='eyebrow'>Estado general</p>" +
      "<h2 class='down'>No se pudo actualizar el estado</h2>" +
      "<p>Comprueba tu conexión e inténtalo de nuevo.</p>";
    document.querySelector("#overview").textContent = hasLoadedStatus
      ? "No se pudo actualizar · Mostrando la última lectura disponible"
      : "No hay datos de estado disponibles en este momento";
    if (!hasLoadedStatus) servicesContainer.replaceChildren();
    document.querySelector("#footerTime").textContent = hasLoadedStatus
      ? "La última actualización correcta se muestra en los datos existentes."
      : "Se volverá a intentar automáticamente.";
  } finally {
    isLoading = false;
  }
}

loadStatus();
setInterval(loadStatus, ${monitoring.refreshMs});
</script>
</body>
</html>`;
}

const HTML = renderPage(CONFIG);
const IMAGE_ORIGINS = [...new Set(
  [CONFIG.site.logoUrl, CONFIG.site.faviconUrl].filter(Boolean).map(url => new URL(url).origin)
)];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/status") {
      try {
        return jsonResponse(url.searchParams.get("check") === "1"
          ? await checkStatusForVisitor(request, env, ctx)
          : await getCachedStatus(request, env, ctx));
      } catch (error) {
        return jsonResponse({
          ...buildStatusResponse(null),
          error: "Unable to retrieve service status"
        }, 503);
      }
    }

    if (url.pathname === "/") {
      return new Response(HTML, {
        headers: {
          "Content-Type": "text/html; charset=UTF-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:${IMAGE_ORIGINS.map(origin => ` ${origin}`).join("")}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          "Cross-Origin-Opener-Policy": "same-origin",
          ...SECURITY_HEADERS
        }
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(refreshStatus(env));
  }
};
