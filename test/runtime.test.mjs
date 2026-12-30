import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import example from "../src/config.example.js";

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve("wrangler"));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare");

test("packaged Worker runs against real local D1 without any external network", async t => {
  const directory = mkdtempSync(join(tmpdir(), "status-monitor-runtime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "src"));
  for (const name of ["index.js", "config-validation.js", "monitor-state.js", "monitoring.js", "notification-payload.js", "state-store.js", "status-api.js"]) {
    copyFileSync(new URL(`../src/${name}`, import.meta.url), join(directory, "src", name));
  }
  const config = structuredClone(example);
  config.monitoring.confirmationDelayMs = 0;
  config.notifications.enabled = true;
  config.notifications.url = "https://notify.example/telegram";
  config.notifications.timeZone = "America/Mexico_City";
  config.notifications.message = "Incidente: {{incident.startedAt}}";
  writeFileSync(join(directory, "src/config.js"), `export default ${JSON.stringify(config)};`);
  copyFileSync(new URL("../wrangler.example.toml", import.meta.url), join(directory, "wrangler.toml"));
  const build = join(directory, "build");
  const command = spawnSync(process.execPath, [
    fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url)),
    "deploy", "--dry-run", "--config", join(directory, "wrangler.toml"), "--outdir", build
  ], {
    cwd: directory, encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, timeout: 60000
  });
  assert.equal(command.status, 0, command.stderr);
  let outbound = 0;
  let healthStatus = 200;
  const notifications = [];
  const options = convertV4MiniflareOptions({
    rootPath: directory, modulesRoot: build, modules: true,
    scriptPath: join(build, "index.js"), compatibilityDate: "2026-12-21",
    compatibilityFlags: ["global_fetch_strictly_public"], cf: false,
    d1Databases: { STATUS_DB: "isolated-runtime-test" },
    bindings: { token_notification_service: "test-only" },
    outboundService: async request => {
      outbound++;
      if (new URL(request.url).hostname === "notify.example") {
        notifications.push(await request.json());
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: healthStatus });
    }
  });
  const mf = new Miniflare({ ...options, telemetry: { enabled: false }, enableDevRegistry: false });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("STATUS_DB");
  const statements = readFileSync(new URL("../schema.sql", import.meta.url), "utf8")
    .replace(/^--.*$/gm, "").split(";").map(sql => sql.trim()).filter(Boolean);
  await db.batch(statements.map(sql => db.prepare(sql)));
  const worker = await mf.getWorker();
  const scheduledTime = new Date();
  assert.equal((await worker.scheduled({ scheduledTime, cron: "* * * * *" })).outcome, "ok");
  const monitors = config.monitors.filter(m => m.enabled !== false).length;
  assert.equal(outbound, monitors);
  const response = await mf.dispatchFetch("https://status.example/api/status?check=1");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).summary.operational, monitors);
  await mf.dispatchFetch("https://status.example/");
  await worker.scheduled({ scheduledTime, cron: "* * * * *" });
  assert.equal(outbound, monitors, "visits and duplicate scheduled events cannot launch more checks");

  healthStatus = 503;
  assert.equal((await worker.scheduled({
    scheduledTime: new Date(scheduledTime.getTime() + 60000), cron: "* * * * *"
  })).outcome, "ok");
  const incident = await db.prepare("SELECT started_at FROM incidents LIMIT 1").first();
  const date = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City", day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    timeZoneName: "short"
  }).format(incident.started_at);
  assert.equal(notifications[0].message, `Incidente: ${date}`);
});
