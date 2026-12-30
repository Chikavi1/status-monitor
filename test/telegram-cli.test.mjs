import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const scriptUrl = new URL("../scripts/telegram-smoke.js", import.meta.url).href;
const configUrl = new URL("../src/config.js", import.meta.url).href;

function runCli({ status = 200, args = [], token = "test-secret", networkFailure = false,
  responseBody = null, actions } = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "--eval", `
    const { default: config } = await import(${JSON.stringify(configUrl)});
    config.notifications = {
      enabled: true, url: "https://notify.example/telegram", message: "{{monitor.name}}"
    };
    config.notifications.actions = ${JSON.stringify(actions)};
    process.argv = ["node", "telegram-smoke.js", ...${JSON.stringify(args)}];
    globalThis.fetch = async (url, options) => {
      if (${networkFailure}) throw new Error("private network details");
      if (${status} === 200) console.log(options.body);
      return new Response(${JSON.stringify(responseBody)}, {
        status: ${status},
        headers: ${JSON.stringify(responseBody === null ? {} : { "Content-Type": "application/json" })}
      });
    };
    await import(${JSON.stringify(scriptUrl)});
  `], {
    encoding: "utf8",
    env: { ...process.env, token_notification_service: token },
    timeout: 5000
  });
}

test("Telegram CLI accepts messages with or without the pnpm separator", () => {
  for (const args of [["--", "Mensaje de prueba"], ["Mensaje de prueba"]]) {
    const result = runCli({ args });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.split("\n")[0]), { message: "Mensaje de prueba" });
    assert.match(result.stdout, /aceptado \(HTTP 200\)/);
    assert.equal(result.stderr, "");
  }
});

test("Telegram CLI sends the configured buttons with the message", () => {
  const actions = [
    { label: "Ver alerta", url: "https://example.com/alerts/123" },
    { label: "Runbook", url: "https://example.com/runbook" }
  ];
  const result = runCli({ args: ["Revisa la alerta"], actions });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.split("\n")[0]), { message: "Revisa la alerta", actions });
});

test("Telegram CLI reports a 403 without a stack trace or secrets", () => {
  const result = runCli({
    status: 403,
    responseBody: JSON.stringify({ detail: "Token o encabezado de autorizacion invalido: test-secret" })
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Error: .*HTTP 403.*token_notification_service.*permisos.*\n$/);
  assert.match(result.stderr, /Token o encabezado de autorizacion invalido: \[REDACTED\]/);
  assert.doesNotMatch(result.stderr, /test-secret|file:\/\/|at main/);
  assert.equal(result.stdout, "");
});

test("Telegram CLI reports missing credentials and network failures clearly", () => {
  for (const token of ["", "REPLACE_WITH_NOTIFICATION_SERVICE_TOKEN"]) {
    const result = runCli({ token });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /token real/);
    assert.equal(result.stdout, "");
  }
  const result = runCli({ networkFailure: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Error: No se pudo contactar.*\n$/);
  assert.doesNotMatch(result.stderr, /private network details|test-secret|file:\/\//);
});

test("Telegram CLI rejects literal quotes introduced by environment file parsing", () => {
  const result = runCli({ token: '"test-secret"' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /comillas literales.*sin espacios alrededor de =/);
  assert.doesNotMatch(result.stderr, /test-secret/);
  assert.equal(result.stdout, "", "invalid credentials must not be sent");
});
