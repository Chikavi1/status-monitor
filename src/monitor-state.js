export const BUCKET_MS = 8 * 60 * 60 * 1000;
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const publicStatus = state => ({
  UP: "operational", DOWN: "outage", DEGRADED: "degraded",
  RECOVERING: "degraded", UNKNOWN: "unknown"
})[state];

export function fingerprint(monitor) {
  return JSON.stringify([
    monitor.url,
    monitor.expectedStatuses ? [...new Set(monitor.expectedStatuses)].sort((a, b) => a - b) : null,
    monitor.expectedBody ? [monitor.expectedBody.path, monitor.expectedBody.value] : null
  ]);
}

export function advance(prior, monitor, observations, settings) {
  const first = observations[0].checkedAt;
  const reset = !prior || prior.fingerprint !== fingerprint(monitor);
  const state = reset ? {
    id: monitor.id, fingerprint: fingerprint(monitor), revision: prior?.revision || 0,
    state: "UNKNOWN", state_since: first, last_checked: first, last_success: null,
    last_scheduled_slot: prior?.last_scheduled_slot ?? -1,
    failures: 0, recoveries: 0, degraded_checks: 0, first_failure: null,
    incident_id: null, sample_hour: Math.floor(first / 3600000),
    bucket_slot: Math.floor(first / BUCKET_MS) * BUCKET_MS,
    bucket_checks: 0, bucket_operational: 0, bucket_unknown: 0
  } : { ...prior };
  const from = state.state;
  const incident = !reset && prior.incident_id ? {
    id: prior.incident_id, started_at: prior.incident_started, peak_state: prior.incident_peak
  } : null;
  const checkedAt = observations.at(-1).checkedAt;
  const slot = Math.floor(checkedAt / BUCKET_MS) * BUCKET_MS;
  const hour = Math.floor(checkedAt / 3600000);
  const flush = prior?.bucket_checks &&
    (reset || prior.bucket_slot !== slot || prior.sample_hour !== hour)
    ? { monitor_id: monitor.id, slot: prior.bucket_slot, checks: prior.bucket_checks,
        operational: prior.bucket_operational, unknown: prior.bucket_unknown } : null;
  if (flush || reset) {
    state.bucket_checks = state.bucket_operational = state.bucket_unknown = 0;
  }
  state.bucket_slot = slot;
  state.sample_hour = hour;
  for (const observation of observations) {
    state.last_checked = observation.checkedAt;
    state.observed = observation.kind;
    state.http_status = observation.httpStatus;
    state.latency = observation.latency;
    state.error = observation.error ?? null;
    if (observation.kind === "healthy") {
      state.last_success = observation.checkedAt;
      state.failures = state.degraded_checks = 0;
      state.recoveries = Math.min(state.recoveries + 1, settings.recoveryThreshold);
      if (state.state === "UP" || state.state === "UNKNOWN" ||
          state.recoveries >= settings.recoveryThreshold) {
        state.state = "UP";
        state.first_failure = null;
      } else {
        state.state = "RECOVERING";
      }
    } else if (observation.kind === "slow") {
      state.last_success = observation.checkedAt;
      state.failures = state.recoveries = 0;
      state.degraded_checks = Math.min(state.degraded_checks + 1, settings.failureThreshold);
      state.first_failure ??= observation.checkedAt;
      if (state.degraded_checks >= settings.failureThreshold) state.state = "DEGRADED";
    } else {
      state.recoveries = state.degraded_checks = 0;
      if (state.state === "RECOVERING") state.state = incident?.peak_state ?? "DOWN";
      state.failures = Math.min(state.failures + 1, settings.failureThreshold);
      state.first_failure ??= observation.checkedAt;
      if (state.failures >= settings.failureThreshold) state.state = "DOWN";
    }
  }
  // Availability counts scheduled observations, not the extra confirmation probe.
  state.bucket_checks++;
  if (["healthy", "slow"].includes(observations.at(-1).kind)) state.bucket_operational++;
  if (observations.at(-1).kind === "unknown") state.bucket_unknown++;
  state.revision++;
  const changed = from !== state.state;
  if (changed) state.state_since = checkedAt;
  let currentIncident = incident;
  if (["DOWN", "DEGRADED"].includes(state.state) && !currentIncident) {
    currentIncident = { id: crypto.randomUUID(), started_at: state.first_failure ?? checkedAt, peak_state: state.state };
  }
  const notify = changed && (
    (state.state === "DOWN" && incident?.peak_state !== "DOWN") ||
    (state.state === "DEGRADED" && !incident) ||
    (state.state === "UP" && Boolean(incident))
  );
  if (currentIncident && state.state === "DOWN") currentIncident = { ...currentIncident, peak_state: "DOWN" };
  const closed = state.state === "UP" && currentIncident;
  state.incident_id = closed ? null : currentIncident?.id ?? null;
  return {
    state, flush, resetIncident: reset ? prior?.incident_id : null,
    incident: currentIncident ? { ...currentIncident, ended_at: closed ? checkedAt : null } : null,
    transition: changed ? {
      id: `${monitor.id}:${crypto.randomUUID()}`, monitor_id: monitor.id,
      incident_id: currentIncident?.id ?? null, from_state: from, to_state: state.state,
      occurred_at: checkedAt
    } : null,
    notify,
    writeIncident: Boolean(currentIncident && (!incident || closed ||
      currentIncident.peak_state !== incident.peak_state))
  };
}
