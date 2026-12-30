import { BUCKET_MS, fingerprint, publicStatus } from "./monitor-state.js";
import { createStore } from "./state-store.js";
import { log } from "./monitoring.js";

const iso = value => value == null ? null : new Date(value).toISOString();
export const CACHE_MS = 10000;
const historyVersion = snapshot => JSON.stringify([
  Math.floor(Date.now() / 3600000),
  snapshot.states.map(s => [s.id, s.sample_hour, s.fingerprint])
]);

export function statusResponse(config, snapshot = null) {
  const now = Date.now();
  const states = new Map((snapshot?.states || []).map(s => [s.id, s]));
  const slots = Array.from({ length: 90 }, (_, i) =>
    Math.floor(now / BUCKET_MS) * BUCKET_MS - (89 - i) * BUCKET_MS);
  const history = { slots, services: {} };
  const buckets = new Map();
  for (const b of snapshot?.buckets || []) buckets.set(`${b.monitor_id}:${b.slot}`, { ...b });
  let stale = false;
  const services = config.monitors.filter(m => m.enabled !== false).map(m => {
    const stored = states.get(m.id);
    const s = stored?.fingerprint === fingerprint(m) ? stored : null;
    const expired = !s || now - s.last_checked > m.intervalSeconds * 1000 + 60000 + m.timeoutMs * 2;
    stale ||= expired;
    const status = expired ? "unknown" : publicStatus(s.state);
    const lastKnown = s?.last_success == null ? null : {
      status: "operational", httpStatus: null, responseTime: null, lastChecked: iso(s.last_success)
    };
    if (stored?.bucket_checks) {
      const key = `${m.id}:${stored.bucket_slot}`;
      const b = buckets.get(key) || { checks: 0, operational: 0, unknown: 0 };
      buckets.set(key, { ...b, checks: b.checks + stored.bucket_checks,
        operational: b.operational + stored.bucket_operational, unknown: b.unknown + stored.bucket_unknown });
    }
    history.services[m.id] = slots.map(slot => {
      const b = buckets.get(`${m.id}:${slot}`);
      return { slot, checks: b?.checks || 0, operational: b?.operational || 0, unknown: b?.unknown || 0 };
    });
    return {
      id: m.id, name: m.name, description: m.description,
      status, state: expired ? "UNKNOWN" : s.state,
      observedStatus: s?.observed ?? null, pendingFailure: Boolean(s?.failures && s.state !== "DOWN"),
      httpStatus: s?.http_status ?? null, responseTime: s?.latency ?? null, latency: s?.latency ?? null,
      lastChecked: iso(s?.last_checked), checkedAt: iso(s?.last_checked),
      lastSuccessfulCheck: iso(s?.last_success), lastIncidentAt: iso(stored?.last_incident),
      stateChangedAt: iso(s?.state_since), intervalSeconds: m.intervalSeconds, stale: expired,
      error: s?.error ?? null, lastKnown, lastKnownStatus: lastKnown?.status ?? null,
      lastKnownChecked: lastKnown?.lastChecked ?? null
    };
  });
  const operational = services.filter(s => s.status === "operational").length;
  const down = services.filter(s => s.status === "outage").length;
  const unknown = services.filter(s => s.status === "unknown").length;
  const status = !services.length || unknown === services.length ? "unknown"
    : operational === services.length ? "operational" : down === services.length ? "outage" : "degraded";
  const checkedTimes = services.filter(s => s.lastChecked).map(s => Date.parse(s.lastChecked));
  const updatedAt = checkedTimes.length ? iso(Math.max(...checkedTimes)) : null;
  return {
    status, lastUpdated: updatedAt, updatedAt,
    lastRunCompletedAt: iso(snapshot?.updatedAt),
    overallStatus: status === "outage" ? "down" : status,
    summary: { total: services.length, operational, down, unknown },
    services, history, ...(stale ? { warning: "Status data is unavailable or stale" } : {})
  };
}

export async function readStatus(request, env, config, metrics, fresh = false) {
  const cache = globalThis.caches?.default;
  const key = new Request(new URL("/__status_d1_v1", request.url));
  const version = JSON.stringify(config.monitors);
  if (!fresh && cache) {
    try {
      const cached = await cache.match(key);
      if (cached) {
        const value = await cached.json();
        if (value.version === version && Date.now() - value.cachedAt < CACHE_MS) {
          return statusResponse(config, value.snapshot);
        }
      }
    } catch { log("error", "cache_read_failed"); }
  }
  const store = createStore(env.STATUS_DB, metrics);
  if (fresh) {
    const updatedAt = await store.lastCompleted();
    const healthy = updatedAt != null && Date.now() - updatedAt < 120000 &&
      !await store.unhealthy(Date.now());
    return { healthy, lastRunCompletedAt: iso(updatedAt) };
  }
  const readStarted = Date.now();
  let snapshot = await store.snapshot(false);
  const historyKey = new Request(new URL("/__status_d1_history_v1", request.url));
  let historyHit = false;
  if (cache) {
    try {
      const cached = await cache.match(historyKey);
      const value = cached && await cached.json();
      if (value?.version === historyVersion(snapshot)) {
        snapshot.buckets = value.buckets;
        historyHit = true;
      }
    } catch { log("error", "history_cache_read_failed"); }
  }
  if (!historyHit) {
    // Read state and flushed buckets in one transaction to avoid counting a flush twice.
    snapshot = await store.snapshot();
    if (cache) {
      try {
        await cache.put(historyKey, new Response(JSON.stringify({
          version: historyVersion(snapshot), buckets: snapshot.buckets
        }), { headers: { "Cache-Control": "public, max-age=3600" } }));
      } catch { log("error", "history_cache_write_failed"); }
    }
  }
  if (!fresh && cache) {
    try {
      await cache.put(key, new Response(JSON.stringify({ version, cachedAt: readStarted, snapshot }), {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=10" }
      }));
    } catch { log("error", "cache_write_failed"); }
  }
  return statusResponse(config, snapshot);
}
