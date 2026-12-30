# Status Monitor

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Tests](https://img.shields.io/badge/tests-node:test-5FA04E?logo=node.js&logoColor=white)](test/status.test.mjs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A lightweight status page for HTTP services, deployed on Cloudflare Workers. It uses Workers KV for status and history and Cache API to reduce public reads.

## Features

- Concurrent, scheduled HTTP checks with a configurable timeout.
- Statuses for operational, degraded, unavailable, and unknown conditions.
- Responsive page with configurable branding, colors, and light or dark themes.
- Thirty-day history, grouped into eight-hour intervals.
- Optional live check when a visitor opens the page.
- Optional Telegram relay notifications for monitor status transitions.
- Structured logs, Workers observability, and a public JSON API.
- No application runtime dependencies.

The interface text is currently in Spanish.

## Requirements

- Node.js 22.19.0 or later and npm.
- A Cloudflare account with access to Workers and Workers KV for deployment.
- Wrangler 4, installed as a development dependency.

## Quick start

From a fresh clone:

```bash
npm ci
cp src/config.example.js src/config.js
cp wrangler.example.toml wrangler.toml
cp .dev.vars.example .dev.vars
```

1. Edit `src/config.js`: replace the example URL with your own public HTTPS health endpoint and customize the page.
2. Edit `wrangler.toml`: choose a Worker name. For local development, the example KV ID is only a placeholder; before deployment, replace it with your own namespace ID as described below.
3. If using notifications, set the notification service token in `.dev.vars` and configure `notifications` in `src/config.js`. Do not commit `.dev.vars`.
4. Run:

```bash
npm test
npm run dev
```

Open the address printed by Wrangler, normally `http://localhost:8787/`. Wrangler uses local KV by default during local development. Scheduled checks do not run automatically in local development; see [Cloudflare's local cron testing documentation](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally). Opening the page performs a live check by default.

The copied `src/config.js`, `wrangler.toml`, and `.dev.vars` files are ignored by Git. Only their example files belong in version control. Changes to the local JavaScript or Wrangler configuration require a new deployment; local `.dev.vars` values are not uploaded as production secrets.

> Ignoring a file does not remove previously committed copies from Git history. Do not put credentials in configuration files or service URLs, even when they are ignored.

## Configuration

### Monitors

Edit the `monitors` list in `src/config.js`:

```js
{
  id: "api",
  name: "Main API",
  description: "Primary service",
  url: "https://example.com/health",
  enabled: true
}
```

- `id`: unique, stable identifier used for status and history; use lowercase letters, numbers, hyphens, or underscores.
- `name` and `description`: public-facing text.
- `url`: public HTTPS endpoint compatible with `GET`. The example URL is a placeholder; replace it.
- `enabled`: optional; set to `false` to skip the monitor.

List order determines display order. Changing the monitor configuration invalidates the current status snapshot until the next scheduled check. Keep IDs stable to preserve the association with existing history.

### Appearance

| `site` option | Description |
|---|---|
| `title` | Page title and header. |
| `companyName` | Footer text; can be empty. |
| `logoUrl`, `faviconUrl` | Public HTTPS image URLs, or empty strings. The visitor's browser requests external images. |
| `theme` | `light`, `dark`, or `auto`. |
| `colors` | `operational`, `degraded`, and `outage` colors as six-digit hexadecimal values. |
| `showDescriptions`, `showLatency`, `showHistory` | Show or hide elements on the page; the API still exposes the corresponding data. |

Check color contrast in both themes. Configuration is validated when the Worker loads; `npm test` also validates the local configuration.

### Monitoring

| `monitoring` option | Description |
|---|---|
| `timeoutMs` | Timeout per check, from 1 to 300,000 milliseconds. Default: 5,000. |
| `refreshMs` | Browser refresh interval, at least 1,000 milliseconds. Default: 30,000. |
| `liveCheckOnEntry` | Whether the page performs a live check on entry. Default: `true`. |

Disabling `liveCheckOnEntry` does **not** disable or protect `/api/status?check=1`. The browser refresh interval does not change the cron schedule, which is configured separately under `[triggers]` in `wrangler.toml`. Consider costs, the hourly history sampling, and the 75-minute staleness threshold before changing the schedule.

### Telegram notifications

#### Configure the relay and message

The Worker calls your notification service, which handles Telegram delivery. A Telegram bot token and chat ID are not needed in this project. Configure the HTTPS relay URL and message template in your local `src/config.js`:

```js
notifications: {
  enabled: true,
  url: "https://your-notification-service.example/v1/alerts/telegram",
  message: "{{monitor.name}}: {{previousStatus}} -> {{monitor.status}}\nURL: {{monitor.url}}\nHTTP: {{monitor.httpStatus}}"
}
```

- `enabled`: set to `false` to disable notifications; disabled notifications do not require a token.
- `url`: your notification service endpoint, not the Telegram Bot API.
- `message`: a nonempty template shared by all monitors. Template values are substituted as plain text, without evaluating JavaScript.

The Worker sends one `POST` per monitor transition with `Content-Type: application/json`, `Authorization: Bearer <token_notification_service>`, and this body:

```json
{ "message": "Example API: operational -> outage\nURL: https://example.com/health\nHTTP: 503" }
```

Supported variables:

| Variable | Value |
|---|---|
| `{{previousStatus}}` | Previous status of this monitor. |
| `{{monitor.id}}`, `{{monitor.name}}`, `{{monitor.description}}` | Configured monitor identity and description. |
| `{{monitor.url}}` | Configured health-check URL. |
| `{{monitor.status}}` | Current `operational`, `outage`, or `unknown` status. |
| `{{monitor.httpStatus}}` | HTTP response code, or `N/D` if unavailable. |
| `{{monitor.responseTime}}` | Check duration in milliseconds, or `N/D` if unavailable. |
| `{{monitor.error}}` | Check error, or `N/D` when there is no error. |
| `{{monitor.lastChecked}}` | Check timestamp in ISO format, or `N/D` if unavailable. |

Unknown variable names fail configuration validation. Do not include secrets in monitor URLs, descriptions, or message templates: the rendered content is sent to the relay and Telegram.

#### Configure local credentials

From the `status-monitor` project directory, create `.dev.vars` if it does not already exist:

```bash
cp .dev.vars.example .dev.vars
```

Replace the placeholder locally:

```dotenv
token_notification_service="YOUR_TOKEN"
```

Set only the raw token, without a `Bearer` prefix. Do not add spaces around `=`: older Node versions can otherwise load the surrounding quotes as part of the credential; the CLI detects and rejects that format. The supported project runtime remains Node.js 22.19.0 or later.

Do not commit `.dev.vars` or put a real token in `.dev.vars.example`. If Postman works, use the resolved value of its token variable, not the literal `{{token}}` text. Rotate credentials if they have been exposed.

#### Send a real test message

Run these commands from `status-monitor`, not from the notification service repository:

```bash
# Default message: "Test Luis."
npm run test:telegram

# Custom message:
npm run test:telegram -- "Prueba personalizada"

# Equivalent pnpm command (an optional -- separator is also supported):
pnpm run test:telegram -- "Prueba personalizada"
```

This command makes a real outbound request using `notifications.url` and the token loaded from `.dev.vars`. Notifications must be enabled. It sends the supplied text literally: it does not render the configured template, run monitor checks, trigger the cron, or modify KV.

An HTTP `2xx` response prints an acceptance message and exits successfully. Check Telegram separately to confirm delivery. Failures exit with a nonzero code and a readable error, without a stack trace; JSON error details from the relay are displayed with the configured token redacted. Requests time out after 10 seconds and redirects are rejected.

| Symptom | Check |
|---|---|
| `Missing script: test:telegram` | Run the command from this project's root directory. |
| `.dev.vars: not found` | Create the local credentials file in this project's root directory. |
| Literal quotes in the token | Remove spaces around `=` in `.dev.vars`. |
| HTTP `401` or `403` | Read the relay's error detail; verify the token, endpoint URL, and endpoint permissions. |
| Connection error or timeout | Check the relay URL and network connectivity. |
| Unsupported Node engine | Use Node.js 22.19.0 or later, also required by Wrangler. |

#### Automatic alerts and production

Only scheduled checks send automatic alerts. They compare each monitor against the stored snapshot:

- The first run establishes a baseline without an alert. A monitor configuration change also resets the notification baseline.
- Each status transition sends a separate message, including failures, `unknown` results, and recoveries.
- Repeated identical statuses do not send another alert. A different HTTP code or error alone does not trigger an alert if the status stays the same.
- Page visits and `/api/status?check=1` do not send alerts or update the shared baseline.

The snapshot is saved before notifications are sent. Failed sends are logged and fail the scheduled task, but are not automatically retried on later unchanged checks. KV's eventual consistency and overlapping runs can also cause duplicate alerts; delivery is not exactly-once. Reliable retries and deduplication would require additional coordination or a queue.

For production, configure the same token as a Worker secret, then deploy your configuration:

```bash
npx wrangler secret put token_notification_service
npx wrangler deploy
```

Wrangler does not upload `.dev.vars` as production secrets. Check Workers Logs for `notification_sent`, `notification_failed`, and `monitoring_failed`. To test the complete automatic flow, use a controlled health endpoint: allow a scheduled baseline check, make the endpoint return an error for the next scheduled check, then restore it to verify the recovery message. Local cron testing is linked in [Quick start](#quick-start).

#### Automated tests without sending messages

```bash
npm test

# Focused CLI tests:
node --test test/telegram-cli.test.mjs
```

The tests mock outbound requests and KV. They cover template substitution on status transitions and recovery, CLI argument handling, credential validation, error reporting, and token redaction without contacting the relay or Telegram.

## Deploy

1. Authenticate and create a namespace in your own Cloudflare account:

   ```bash
   npx wrangler login
   npx wrangler kv namespace create STATUS_KV
   ```

2. Replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in your local `wrangler.toml` with the returned ID. Verify the Worker name and account before deploying. Do not reuse someone else's namespace without permission.
3. Validate and deploy:

   ```bash
   npm test
   npm run deploy:check
   npx wrangler deploy
   ```

4. Check `/api/status`, confirm the cron trigger in the Cloudflare dashboard, and review Workers Logs and Traces. If the cron has not produced a snapshot yet, `/api/status?check=1` provides a live result without persisting it.

`deploy:check` is a dry run: it verifies packaging, not remote bindings or deployed behavior.

## How it works

```text
Cron Trigger (every 5 minutes)
        |
        v
Concurrent checks --> configured HTTPS services
        |
        v
Changed status or hourly sample?
        | yes
        v
Workers KV: status:latest + legacy status:history
        |
        v
Cache API (30-second freshness)
        |
        v
/api/status or public page
```

The cron checks enabled monitors and stores a snapshot when status changes or an hourly history sample is due. History retains up to 90 eight-hour buckets. Public requests use a local Cache API entry before reading KV; a cached backup may be used if KV is unavailable. The live-check endpoint runs checks for that request only and does not change shared status or history.

| Status | Meaning |
|---|---|
| `operational` | The HTTP response is successful. |
| `outage` | The service responded with a non-successful HTTP status. |
| `unknown` | A timeout, connection error, or otherwise indeterminate result. |
| `degraded` | Overall status indicates a mixture of service states. |

Checks follow redirects; the final response determines success. Network failures are `unknown` because they do not prove the service itself is down. `lastKnown` retains the last valid HTTP result.

## API

### Shared status

```http
GET /api/status
```

Returns the stored snapshot and history. Browser caching is disabled with `Cache-Control: no-store`.

### Live check

```http
GET /api/status?check=1
```

Runs checks immediately for that response without updating shared status. The endpoint is public and can create outbound traffic.

The response retains compatibility fields including `status`, `lastUpdated`, `updatedAt`, `overallStatus`, `summary`, `latency`, `checkedAt`, and `history`. `services[].status` uses `outage`; the legacy `overallStatus` value uses `down` for an overall outage.

## Security and operations

- Store secrets using [Wrangler secrets](https://developers.cloudflare.com/workers/configuration/secrets/), not in source, URLs, or configuration files. Git ignore is not encryption or access control.
- Do not expose sensitive endpoints, credentials, internal metadata, or personal data in public responses or logs. Local configuration is bundled into the deployed Worker; public-facing values and image URLs reach visitors.
- The public live-check endpoint can generate outbound traffic. Apply suitable Cloudflare WAF, rate limiting, and bot controls; rate limiting alone is not an authorization boundary.
- Use HTTPS health endpoints with no side effects and minimal response bodies. Use independent external monitoring when regional failures matter.
- Estimate costs and load before increasing check frequency or traffic, and monitor [Workers](https://developers.cloudflare.com/workers/platform/limits/) and [KV](https://developers.cloudflare.com/kv/platform/pricing/) limits.
- Review compatibility changes and run tests before updating the Worker's compatibility date.

## Consistency and limitations

Workers KV is eventually consistent: writes may take 60 seconds or longer to appear elsewhere. Cache API entries are local to each data center and can be evicted early. KV does not offer global compare-and-swap or transactions; overlapping runs or stale reads can lose history updates. Strong coordination requires a different design, such as Durable Objects.

History samples at most once per hour, so availability percentages are estimates based on available samples, not every five-minute check. If a valid snapshot is older than 75 minutes or unavailable, services are shown as `unknown`.

With the default cron there are approximately 288 scheduled runs per day, each checking every enabled service. KV operations and costs vary with status changes, history sampling, cache behavior, traffic, and account limits.

## Contributing and security reports

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Preserve existing API fields, statuses, and KV keys unless a compatible migration is documented.

## License

[MIT](LICENSE)
