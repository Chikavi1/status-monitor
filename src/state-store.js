import { RETENTION_MS } from "./monitor-state.js";

const STATE_COLUMNS = [
  "id", "fingerprint", "revision", "state", "state_since", "last_checked", "last_scheduled_slot", "last_success",
  "observed", "http_status", "latency", "error", "failures", "recoveries", "degraded_checks",
  "first_failure", "incident_id", "sample_hour", "bucket_slot", "bucket_checks",
  "bucket_operational", "bucket_unknown"
];
const STATES = `SELECT s.*, i.started_at AS incident_started, i.peak_state AS incident_peak,
  (SELECT MAX(started_at) FROM incidents WHERE monitor_id=s.id) AS last_incident
  FROM monitor_state s LEFT JOIN incidents i ON i.id=s.incident_id`;

export function createStore(binding, metrics) {
  if (!binding) throw new Error("Missing STATUS_DB D1 binding");
  const db = binding.withSession ? binding.withSession("first-primary") : binding;
  const stmt = (sql, args = []) => db.prepare(sql).bind(...args);
  async function batch(statements) {
    const results = await db.batch(statements);
    for (const result of results) {
      if (!result.success) throw new Error("D1 statement failed");
      metrics.d1Reads += result.meta?.rows_read ?? 0;
      metrics.d1Writes += result.meta?.rows_written ?? 0;
      metrics.d1DurationMs += result.meta?.duration ?? 0;
      metrics.d1Retries += Math.max(0, (result.meta?.total_attempts ?? 1) - 1);
    }
    metrics.d1Calls++;
    metrics.d1Statements += results.length;
    return results;
  }
  async function query(sql, args = []) {
    return (await batch([stmt(sql, args)]))[0].results;
  }
  return {
    async acquire(owner, slot, now) {
      return (await query(`UPDATE monitor_runtime SET lease_owner=?, lease_until=?, last_slot=?
        WHERE id=1 AND lease_until<=? AND last_slot<? RETURNING *`,
      [owner, now + 120000, slot, now, slot]))[0];
    },
    async states() { return query(STATES); },
    async snapshot(includeBuckets = true) {
      const statements = [
        stmt(STATES),
        stmt("SELECT last_completed FROM monitor_runtime WHERE id=1")
      ];
      if (includeBuckets) statements.push(
        stmt("SELECT * FROM history_buckets WHERE slot>=?", [Date.now() - RETENTION_MS])
      );
      const result = await batch(statements);
      return { states: result[0].results, buckets: result[2]?.results ?? [],
        updatedAt: result[1].results[0]?.last_completed ?? null };
    },
    async lastCompleted() {
      return (await query("SELECT last_completed FROM monitor_runtime WHERE id=1"))[0]?.last_completed ?? null;
    },
    async commit(owner, plans, now, prune, retired = []) {
      // An expired or replaced owner violates the CHECK and rolls back the entire batch.
      const statements = [stmt(`UPDATE monitor_runtime SET lease_until=
        CASE WHEN lease_owner=? AND lease_until>? AND
        (committed_owner IS NULL OR committed_owner<>?) THEN lease_until ELSE -1 END,
        committed_owner=?, last_pruned_hour=CASE WHEN ? THEN ? ELSE last_pruned_hour END
        WHERE id=1`, [owner, now, owner, owner, prune ? 1 : 0, Math.floor(now / 3600000)])];
      for (const state of retired) {
        if (state.incident_id) statements.push(stmt(
          "UPDATE incidents SET ended_at=?,resolution='disabled' WHERE id=? AND ended_at IS NULL",
          [now, state.incident_id]
        ));
        statements.push(
          stmt(`UPDATE monitor_state SET fingerprint='',state='UNKNOWN',state_since=?,revision=revision+1,
            failures=0,recoveries=0,degraded_checks=0,first_failure=NULL,incident_id=NULL WHERE id=?`,
          [now, state.id]),
          stmt("INSERT INTO transitions VALUES(?,?,?,?,?,?)",
            [`${state.id}:${crypto.randomUUID()}`, state.id, state.incident_id, state.state, "UNKNOWN", now])
        );
      }
      for (const plan of plans) {
        if (plan.resetIncident) statements.push(stmt(
          "UPDATE incidents SET ended_at=?, resolution='reconfigured' WHERE id=? AND ended_at IS NULL",
          [now, plan.resetIncident]
        ));
        if (plan.incident && plan.writeIncident) {
          const i = plan.incident;
          statements.push(stmt(`INSERT INTO incidents(id,monitor_id,started_at,ended_at,peak_state,resolution)
            VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ended_at=excluded.ended_at,
            peak_state=excluded.peak_state, resolution=excluded.resolution`,
          [i.id, plan.state.id, i.started_at, i.ended_at, i.peak_state, i.ended_at === null ? null : "recovered"]));
        }
        const s = plan.state;
        statements.push(stmt(`INSERT INTO monitor_state(${STATE_COLUMNS.join(",")})
          VALUES(${STATE_COLUMNS.map(() => "?").join(",")}) ON CONFLICT(id) DO UPDATE SET
          ${STATE_COLUMNS.slice(1).map(column => `${column}=excluded.${column}`).join(",")}`,
        STATE_COLUMNS.map(column => s[column] ?? null)));
        if (plan.flush) {
          const h = plan.flush;
          statements.push(stmt(`INSERT INTO history_buckets VALUES(?,?,?,?,?)
            ON CONFLICT(monitor_id,slot) DO UPDATE SET checks=checks+excluded.checks,
            operational=operational+excluded.operational, unknown=unknown+excluded.unknown`,
          [h.monitor_id, h.slot, h.checks, h.operational, h.unknown]));
        }
        if (plan.transition) {
          const e = plan.transition;
          statements.push(stmt("INSERT INTO transitions VALUES(?,?,?,?,?,?)",
            [e.id, e.monitor_id, e.incident_id, e.from_state, e.to_state, e.occurred_at]));
          if (plan.message) statements.push(stmt(`INSERT INTO notification_outbox
            (event_id,message,created_at,next_attempt) VALUES(?,?,?,?)`,
          [e.id, plan.message, now, now]));
        }
      }
      if (prune) {
        const cutoff = now - RETENTION_MS;
        statements.push(
          stmt("DELETE FROM notification_outbox WHERE created_at<? AND (finished_at IS NOT NULL OR dead=1)", [cutoff]),
          stmt(`DELETE FROM transitions WHERE occurred_at<? AND id NOT IN
            (SELECT event_id FROM notification_outbox)`, [cutoff]),
          stmt(`DELETE FROM incidents WHERE ended_at<? AND id NOT IN
            (SELECT incident_id FROM transitions WHERE incident_id IS NOT NULL)
            AND id NOT IN (SELECT incident_id FROM monitor_state WHERE incident_id IS NOT NULL)`, [cutoff]),
          stmt("DELETE FROM history_buckets WHERE slot<?", [cutoff]),
          stmt("DELETE FROM monitor_state WHERE last_checked<? AND incident_id IS NULL", [cutoff])
        );
      }
      await batch(statements);
    },
    async release(owner, completed) {
      await query(`UPDATE monitor_runtime SET lease_owner=NULL, lease_until=0,
        last_completed=COALESCE(?,last_completed) WHERE id=1 AND lease_owner=?`, [completed, owner]);
    },
    async pending(now) {
      return query(`SELECT o.event_id FROM notification_outbox o
        JOIN transitions t ON t.id=o.event_id
        WHERE o.finished_at IS NULL AND o.dead=0 AND o.next_attempt<=? AND o.lease_until<=?
        AND NOT EXISTS (
          SELECT 1 FROM transitions earlier JOIN notification_outbox old ON old.event_id=earlier.id
          WHERE earlier.monitor_id=t.monitor_id AND old.finished_at IS NULL
          AND (earlier.occurred_at<t.occurred_at OR
            (earlier.occurred_at=t.occurred_at AND earlier.id<t.id))
        )
        ORDER BY o.next_attempt, o.created_at, o.event_id LIMIT 8`, [now, now]);
    },
    async claim(event, owner, now) {
      return (await query(`UPDATE notification_outbox SET lease_owner=?,lease_until=?
        WHERE event_id=? AND finished_at IS NULL AND dead=0 AND next_attempt<=? AND lease_until<=?
        RETURNING *`, [owner, now + 30000, event, now, now]))[0];
    },
    async delivery(event, owner, values) {
      await query(`UPDATE notification_outbox SET attempts=attempts+1,finished_at=?,dead=?,
        next_attempt=?,last_error=?,lease_owner=NULL,lease_until=0
        WHERE event_id=? AND lease_owner=?`,
      [values.finished, values.dead, values.next, values.error, event, owner]);
    },
    async unhealthy(now) {
      return (await query(`SELECT event_id FROM notification_outbox WHERE finished_at IS NULL
        AND (dead=1 OR created_at<?) LIMIT 1`, [now - 600000])).length > 0;
    }
  };
}
