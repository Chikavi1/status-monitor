# Status Monitor

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Tests](https://img.shields.io/badge/tests-node:test-5FA04E?logo=node.js&logoColor=white)](test/status.test.mjs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A lightweight HTTP status page on Cloudflare Workers, with transactional D1
state, incidents, a persistent Telegram notification outbox, and Cache API.
There are no application runtime dependencies.

## Preview

![Status Monitor showing overall system health, per-service availability, response times, and 30-day history](docs/images/status-monitor.png)

The Spanish interface retains branding, themes, response times and 30-day history.
Each service's last check and incident remain available through the API.

## Quick start

Requirements: Node.js **22.19.0+**, a Cloudflare Workers Free account with D1,
and the project's installed Wrangler.

```sh
npm ci
cp src/config.example.js src/config.js
cp wrangler.example.toml wrangler.toml
cp .dev.vars.example .dev.vars
```

Configure public HTTPS health endpoints and branding in `src/config.js`.
For a **new, empty local database**:

```sh
npx wrangler d1 execute STATUS_DB --local --file schema.sql
npm test
npm run dev -- --test-scheduled
```

Open the address printed by Wrangler. Local cron does not run automatically:

```sh
curl "http://localhost:8787/cdn-cgi/local/scheduled"
curl "http://localhost:8787/api/status"
```

**Triggering a local scheduled event really checks your configured services and,
if enabled, calls your notification relay.** Use controlled test endpoints and
disable notifications for development unless deliberately testing delivery.
Automated tests intercept outbound traffic, including the packaged Worker test.

`src/config.js`, `wrangler.toml` and `.dev.vars` are ignored installation files.
Never commit credentials, real resource IDs, data exports or private configuration.

### Clean D1 base versus an existing KV installation

**`schema.sql` is the versioned fresh-install schema, not a KV migration.**
New projects start directly with `STATUS_DB`; there is no KV runtime fallback,
automatic import, or automatic schema initialization.

Do not run a production cutover as though it were a new installation.
Keep installation-specific import tools, backups and legacy rollback code outside
Git. Import into a separate empty D1, validate it locally first, stop the old
scheduled writer before switching, and retain KV unchanged during validation.
Never force an import into a populated database or delete KV to make it work.

## How it works

```text
Minute cron -> acquire D1 lease -> select due monitors
            -> bounded HTTP checks and targeted failure confirmation
            -> atomic state + incident + transition + notification outbox
            -> bounded outbox delivery -> optional independent watchdog ping

Dashboard -> short Cache API entry -> persisted D1 state
          -> separately cached historical buckets + current counters
```

The dashboard never probes services. `/api/status?check=1` remains accepted for
old clients, but is now an alias of the read-only status endpoint.

### Persistence and concurrency

- `monitor_state`: current state, last observation, last success, failure/recovery
  counters and unflushed availability counters.
- `incidents`: observed start, end, highest severity and resolution.
- `transitions`: uniquely identified state changes, including recovery progress.
- `notification_outbox`: immutable rendered message, delivery attempts, next retry,
  delivery lease, acceptance time and last error.
- `history_buckets`: flushed eight-hour counters, with a 30-day retention window.
- `monitor_runtime`: one scheduler lease, committed owner, completed cycle and
  last scheduled slot. It does not create a new coordination row every minute.

D1 `batch()` atomically commits state, incidents, transitions and notification
events. A database constraint fences expired/replaced owners and repeated commits.
Only one invocation acquires a given minute slot. Crashed owners expire after
two minutes; work is resumed by a later cron, not a permanent timer.

Read failures do not create incidents or mark all services DOWN. An unavailable
database prevents safe coordinated checks; the cycle fails visibly and the
independent watchdog stops receiving success signals. Pending messages survive.
Do not run old KV and new D1 schedulers concurrently: their locks are independent.

## Configuration

### Monitors and health checks

```js
{
  id: "api",
  name: "Main API",
  description: "Primary service",
  url: "https://example.com/ready",
  criticality: "critical",
  intervalSeconds: 60,
  timeoutMs: 5000,
  expectedStatuses: [200],
  expectedBody: { path: "database.ready", value: true },
  degradedAfterMs: 1500,
  enabled: true
}
```

Only identity, name, description and URL are required.

| Option | Default / behavior |
|---|---|
| `id` | Stable, unique lowercase identifier; keep it to preserve history. |
| `criticality` | `critical` or `secondary`; default `critical`. |
| `intervalSeconds` | Critical: 60; secondary: 300. Multiples of 60, up to 86,400. Use 120 for a two-minute secondary service. |
| `timeoutMs` | Inherits `monitoring.timeoutMs`; maximum 5,000 ms to bound cycles. |
| `expectedStatuses` | Any 2xx if omitted; otherwise a nonempty list of accepted 2xx codes. |
| `expectedBody` | Optional JSON dot-path/scalar equality. Body inspection is limited to 8 KiB. |
| `degradedAfterMs` | Optional latency threshold; choose from measured service p95/p99, not guesswork. |
| `enabled` | Set `false` to stop checking/displaying a monitor without erasing its history. |

Checks use GET, request no cached data, and **do not follow redirects**. A login
redirect is not a successful health check. An HTTP 200 page alone does not prove
dependency readiness: implement a cheap, side-effect-free readiness endpoint
that returns failure when essential dependencies are unavailable. Liveness should
not fail merely because a nonessential dependency is slow.

Renaming a monitor or changing its interval does not reset incidents. Changing
its URL or response-validation contract resets only that monitor's confirmation
baseline and closes any old incident as `reconfigured`, not `recovered`.
Disabling/removing it closes its open incident as `disabled`, without a recovery
alert; reenabling starts a new confirmation baseline without deleting history.
Initial healthy checks are silent; an initially unhealthy service is confirmed
and can generate its first incident.

### Monitoring controls

| `monitoring` option | Default / limits |
|---|---|
| `timeoutMs` | 5,000 ms; inherited by individual monitors. |
| `refreshMs` | Browser polling, 30,000 ms; independent of service check intervals. |
| `concurrency` | 4, configurable from 1 to 4. |
| `maxHealthRequests` | 32, configurable from 2 to 40. |
| `confirmationDelayMs` | 10,000 ms, maximum 15,000. Zero is useful in tests. |
| `failureThreshold` | 2 consecutive failed observations; configurable up to 5. |
| `recoveryThreshold` | 2 consecutive healthy scheduled observations; up to 5. |

The legacy `liveCheckOnEntry` option is accepted but ignored.
The cron in `wrangler.example.toml` ticks every minute; monitors only run when due.
Cadence uses scheduled minute slots, not the previous response completion time,
so a slow check does not accidentally make a one-minute monitor run every two minutes.

Each selected service reserves two HTTP attempts, even if it ends up using one.
With the default budget, up to **16 due monitors** fit per cycle. Deferred work is
logged as `check_budget_exhausted` and makes supervision unhealthy; it is not
silently treated as successfully checked. Size/split monitor groups before
increasing beyond that capacity. Increasing concurrency does not increase the
50-external-subrequest allowance.

The maximum configured HTTP budget is 40 health attempts + 8 notifications +
1 watchdog ping = 49 external requests. Redirects cannot secretly multiply it.
Bindings are measured separately. Large batches must also fit CPU and wall time;
cycles exceeding the execution budget fail supervision.

### State machine

| State | Behavior / public status |
|---|---|
| `UP` | Healthy / `operational`. |
| `DEGRADED` | Sustained latency degradation / `degraded`. |
| `DOWN` | Consecutive failed observations / `outage`. |
| `RECOVERING` | Initial recovery, not yet stable / `degraded`. |
| `UNKNOWN` | No valid baseline or stale information / `unknown`. |

A first failure from an established healthy baseline gets one targeted check
after the confirmation delay, not retries of every service. Persistent DOWN
services receive normal scheduled checks. Two healthy scheduled observations
confirm recovery. A relapse during recovery stays in the same incident and does
not send another DOWN alert.

Network errors remain `observedStatus: "unknown"` with an error reason; repeated
failures confirm that the service is unreachable **from this monitoring location**,
not proof that it is unavailable everywhere.

With one-minute checks, 5-second timeouts and a 10-second confirmation delay,
the nominal worst-case confirmation is about `60 + 5 + 10 + 5 = 80 seconds`,
plus scheduling, database and delivery delays. This is not a real-time SLA.

### Appearance

`site` retains `title`, `companyName`, optional HTTPS `logoUrl`/`faviconUrl`,
`theme` (`light`, `dark`, `auto`), hexadecimal `colors` (`operational`, `degraded`,
`outage`), and `showDescriptions`, `showLatency`, `showHistory`.
Values are validated and escaped; external images are loaded by visitors.

## Telegram and reliable delivery

The relay receives a `POST` with `Authorization: Bearer <token_notification_service>`.
This project does not need your bot token or chat ID.

Configure `notifications.enabled`, HTTPS `url` and a nonempty `message` in
`src/config.js`. Add optional buttons with `actions`:

```js
notifications: {
  enabled: true,
  url: "https://relay.example.com/telegram",
  timeZone: "America/Mexico_City",
  message: "ALERTA: {{monitor.name}} - {{monitor.status}}",
  actions: [
    { label: "Ver estado", url: "https://status.example.com/" },
    { label: "Runbook", url: "https://example.com/runbook" }
  ]
}
```

Each action needs a nonempty label and an HTTPS URL without credentials.
URLs and labels are literal values, not templates. The relay receives:

```json
{"message":"Revisa la alerta","actions":[{"label":"Ver estado","url":"https://status.example.com/"}]}
```

Omit `actions` or use `[]` to send only `{"message":"..."}`, as before. Store
only the raw relay credential in local `.dev.vars`:

```dotenv
token_notification_service="YOUR_TOKEN"
```

Do not add `Bearer`, spaces around `=`, or literal surrounding quotes to the
resolved token. Rotate exposed credentials. Local files are not uploaded as secrets.

Supported template placeholders:

- `{{previousStatus}}`
- `{{monitor.id}}`, `{{monitor.name}}`, `{{monitor.description}}`, `{{monitor.url}}`
- `{{monitor.status}}`, `{{monitor.state}}`, `{{monitor.httpStatus}}`
- `{{monitor.responseTime}}`, `{{monitor.error}}`, `{{monitor.lastChecked}}`
- `{{event.id}}`, `{{incident.startedAt}}`, `{{incident.durationSeconds}}`

`notifications.timeZone` controls the dates in notifications using an IANA time
zone. For Guadalajara, use `America/Mexico_City`; for example, `30/12/2026,
11:01:00 GMT-6`. If omitted, the default is `UTC`. Invalid zones fail configuration
validation. This does not change timestamps in storage or the public API, which
continues to return ISO timestamps. Pending notifications keep their original text.

Unknown placeholders fail validation. Messages and buttons are frozen when the
transition is committed; retries retain the same event ID and payload. Pending
notifications created before buttons were configured remain unchanged. A duration is the
**observed incident duration**, including confirmation/recovery, not the exact
unobservable instant the server stopped serving traffic.

### When notifications happen

| Situation | Notification |
|---|---|
| First healthy baseline | None |
| One transient failed check followed by success | None |
| Confirmed degradation | One degraded event |
| Confirmed DOWN, or escalation of degraded to DOWN | One DOWN event |
| Still DOWN | No reminders |
| First recovery success (`RECOVERING`) | None |
| Failure during recovery | No repeated DOWN event for the same incident |
| Confirmed recovery (`UP`) | One recovery event, with duration |
| Relay unavailable | Same event stays pending |
| Cosmetic configuration change | No new baseline or alert |

Button payloads are stored in the existing outbox message column, so no database
migration is required. Before rolling back to a version without button support,
resolve pending button notifications; older versions cannot decode those payloads.

Messages are delivered **in monitor order**: a recovery cannot overtake its
pending DOWN message. Delivery uses a 10-second timeout, at most eight events per
cycle and two concurrent sends. Network failures, 408, 429 and 5xx retry with
exponential backoff, jitter and bounded `Retry-After`. At most six attempts are
made; other HTTP failures, including 401/403/redirects, are blocked immediately.
Blocked events and pending deliveries older than ten minutes make supervision
unhealthy. Finished/blocked events and closed incident history have 30-day retention;
unfinished retryable events are not deleted by cleanup.

After fixing a permanent relay error, explicitly requeue reviewed events:

```sql
UPDATE notification_outbox
SET dead=0, attempts=0, next_attempt=0, last_error=NULL
WHERE event_id='REVIEWED_EVENT_ID' AND finished_at IS NULL;
```

Do not acknowledge/delete events just to silence supervision.
Disabling notifications pauses delivery and stops creating new notification
events; reenabling resumes the existing backlog.

**Exactly-once delivery needs relay support.** The Worker sends
`Idempotency-Key: <event.id>`, but the relay must persist/enforce it. Without that,
an accepted request followed by a lost response can be delivered twice.
HTTP 2xx confirms relay acceptance, not independent Telegram delivery.

### Real CLI test

From this project's root, with notifications enabled:

```sh
npm run test:telegram -- "Mensaje de prueba"
pnpm run test:telegram -- "Mensaje de prueba"
```

This sends real text and the configured buttons to the relay without checking services or changing D1.
The optional pnpm `--` separator is supported. It times out after ten seconds,
rejects redirects, redacts the token from reported relay errors and exits nonzero
on failure. A 403 usually means wrong credentials or endpoint permissions; if
Postman works, compare the resolved token, not its variable name.

## Dashboard API and freshness

- `GET /api/status`: persisted status and history; no HTTP checks.
- `GET /api/status?check=1`: compatibility alias, also read-only.
- `GET /api/health`: uncached supervision/readiness; 503 before a successful
  cycle, after two minutes without one, or for blocked/overdue notification delivery.

Public responses preserve `status`, `lastUpdated`, `updatedAt`, `overallStatus`,
`summary`, `services`, `latency`, `checkedAt`, `lastKnown` and `history`.
Additional fields include `state`, `observedStatus`, `lastSuccessfulCheck`,
`lastIncidentAt`, `stateChangedAt`, `intervalSeconds`, `pendingFailure` and `stale`.
`updatedAt` is the latest persisted check; `lastRunCompletedAt` separately tracks
successful completion of the full cycle, including delivery supervision.
`lastKnown` now records the last successful observation timestamp; historical HTTP
codes/latencies are not invented. Health URLs and outbox contents are not public.

Browsers receive `Cache-Control: no-store`; the Worker caches snapshots for at
most **10 seconds per data center**. This is bounded eventual freshness, not
global immediate invalidation. History is cached separately and invalidated by
the hour and each monitor's flush/configuration generation. Pending counters are
merged without double-counting transactionally flushed history.

A service expires after its interval + 60 seconds grace + twice its timeout.
Expired information becomes UNKNOWN, never old green or a fabricated DOWN.
After cache expiry, D1 failure produces HTTP 503; no long-lived healthy fallback
is used. The browser replaces previous readings and clears unreliable cards.

Availability uses scheduled final observations, including unknowns, rather than
hourly snapshots; confirmation probes do not inflate the denominator. Bars cover
90 eight-hour slots. A slow but ready response remains available; latency
degradation is tracked separately through state transitions. Unknown observations
count conservatively as non-operational and are not silently omitted.

## External supervision

Use an independent provider, such as a dead-man's-switch service, to detect a
stopped cron or exhausted storage. Optionally configure the ignored secret
`MONITOR_HEARTBEAT_URL` with the provider's private HTTPS ping URL.

The Worker sends a single success POST after persisted work and outbox processing.
Duplicate cron invocations and failed/deferred cycles do not ping. Set a suitable
period/grace (for example one minute plus one minute) and an independent alert
channel, not only the same relay. A failed monitored service does not by itself
mean the monitor is broken.

Alternatively, an independent HTTP monitor can inspect `/api/health`.
Do not add timer-based heartbeats to application services unless they prove
useful work; batch jobs should signal actual completion.

## Deployment and rollback

The commands below are **operator actions**, not automatically executed by setup.

### New installation

1. Authenticate to the intended account and create a new D1:

   ```sh
   npx wrangler d1 create status-monitor
   ```

2. Put its real ID in the ignored `wrangler.toml`. Verify account, Worker name,
   endpoints, bindings and minute cron. Do not deploy the example placeholder.
3. Initialize the **new empty** database:

   ```sh
   npx wrangler d1 execute STATUS_DB --remote --file schema.sql
   ```

4. Configure required secrets through your approved secret-management workflow.
   `wrangler secret put` can deploy a new version immediately; do not casually
   change secrets on an existing production Worker.
5. Validate and deploy only when approved:

   ```sh
   npm test
   npm run deploy:check
   npx wrangler deploy
   ```

6. Observe completed cycles, incidents, acceptance and actual Telegram delivery.
   Schedule changes can take up to 15 minutes to propagate.

The dry run verifies packaging, not remote IDs, account quotas or production CPU.

### Rollback

- Record the stable Worker version and export D1 before any later schema change.
- Roll back only to a version compatible with the current schema.
- Coordinate scheduler changes and in-flight work; never activate two independent
  notification writers.
- Keep pending events, D1 and any retained legacy KV intact.
- A Worker code rollback **does not restore databases, bindings or their data**.
- Returning to a legacy KV version requires the installation's private runbook:
  frozen KV cannot reproduce the D1-era history automatically.

See [Cloudflare rollback limitations](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).

### Manual production checklist

- [ ] Confirm intended account, Free plan headroom, real D1 ID and no remote dev bindings.
- [ ] For an existing installation: backup, locally validate import and stop the old writer.
- [ ] Verify `schema.sql` is bootstrap only; no private import/export/config files staged.
- [ ] Test real readiness semantics; do not mistake login/homepage 200 for healthy dependencies.
- [ ] Test transient failure, confirmed DOWN, unchanged DOWN, recovery and relapse.
- [ ] Verify one transition/event under simultaneous invocations.
- [ ] Fail the relay, restore it, check ordered retries and permanent-error visibility.
- [ ] Confirm relay idempotency support or accept/document residual duplicates.
- [ ] Verify dashboard visits produce zero health requests and stale data becomes UNKNOWN.
- [ ] Test independent supervision by deliberately stopping a controlled test scheduler.
- [ ] Measure production CPU p95/p99, D1 rows, logs and account-wide usage before expanding.
- [ ] Rehearse rollback and retain both data stores during the validation window.

## Observability and cost comparison

Structured `monitoring_metrics` and `request_metrics` include invocation type,
HTTP subrequests, checks, confirmations, notification attempts/errors/retries,
D1 calls/statements, actual D1 `rows_read`/`rows_written`, D1 retries/duration,
remaining KV operations (zero), errors and wall time. Scheduled logs include a run ID.

**CPU is not wall time.** Workers does not expose a trustworthy per-invocation CPU
stopwatch to this code: `cpuMs` is intentionally null and points to Workers
Analytics. Use [Workers metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)
for CPU percentiles, memory per isolate and GC. Use D1 metrics for billed rows and
Observability for ingest bytes; logs are not an independent billing ledger.
Keep account-wide daily quota alerts; other projects share Free allowances.

Example: four services, all configured every minute, no visitors/incidents:

| Metric/day | Previous five-minute KV implementation | New D1 implementation |
|---|---:|---:|
| Cron invocations | 288 | 1,440 |
| Base health HTTP requests | 1,152 | 5,760 |
| Health HTTP per dashboard visit | 4 | 0 |
| KV cron reads | About 288 | 0 |
| Stable KV writes | About 24 | 0 |
| D1 state/coordination writes | 0 | About 10,080 |
| D1 hourly bucket writes | 0 | About 96, plus new-row/index overhead |
| Watchdog pings, if configured | 0 | 1,440 |

The stable D1 estimate is `R × (N + 3) + 24 × N`, where `R=86400/intervalSeconds`.
Initial inserts, transition indexes, incidents, deliveries and retention deletes
add writes. Public cache misses add D1 reads; hourly history caching avoids
reading all 360 historical rows on every refresh. More monitoring does not
magically consume less: savings come from eliminating visitor checks and
using lower frequencies for secondary services.

Workers Free currently provides 100,000 invocations/day, 10 ms CPU/invocation
and 50 external subrequests/invocation. D1 Free provides 5 million rows read and
100,000 rows written/day. Four one-minute services use roughly 10.2% of the D1
write allowance before incidental overhead. **$0 is expected only if the entire
account remains within its allowances**; relay/provider costs are separate.

At 100 services all checked every minute the simple D1 write model exceeds
100,000/day, before indexes, and cannot fit this single group's HTTP budget.
Ten critical one-minute services plus ninety five-minute services yield 40,320
base checks/day, but still require appropriately partitioned execution groups.
Do not deploy that scale using this four-service capacity assumption.

Each continuously open browser tab still invokes the Worker 2,880 times/day at
30-second refresh, even on cache hits. Roughly 35 such tabs exceed the request
allowance. Targets that are Workers in the same account also consume inbound
requests on those targets.

Sources: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/),
[Observability pricing](https://developers.cloudflare.com/observability/pricing/).

## Testing and contributing

```sh
npm test
node --test test/monitoring.test.mjs test/status.test.mjs
node --test test/telegram-cli.test.mjs
```

Tests use real in-memory SQLite for transactions and a packaged Worker with
isolated D1 in workerd. Runtime testing uses Wrangler's installed Miniflare,
without adding a separate runtime dependency or contacting configured services.
Read [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
