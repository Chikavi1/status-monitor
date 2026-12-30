import config from "../src/config.js";
import { validateConfig } from "../src/config-validation.js";
import { notificationPayload } from "../src/notification-payload.js";

async function main() {
  const { notifications } = validateConfig(structuredClone(config));
  if (!notifications?.enabled || !notifications.url) {
    throw new Error("Activa notifications y configura notifications.url en src/config.js");
  }

  const token = process.env.token_notification_service?.trim();
  if (!token || token === "REPLACE_WITH_NOTIFICATION_SERVICE_TOKEN") {
    throw new Error("Configura token_notification_service con un token real en .dev.vars.");
  }
  if (/^["']|["']$/.test(token)) {
    throw new Error('El token se cargo con comillas literales. En .dev.vars usa token_notification_service="TU_TOKEN", sin espacios alrededor de =.');
  }

  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const message = args.join(" ") || "Test Luis.";
  let response;
  try {
    response = await fetch(notifications.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(notificationPayload(message, notifications.actions)),
      signal: AbortSignal.timeout(10000),
      redirect: "error"
    });
  } catch {
    throw new Error("No se pudo contactar al servicio. Revisa la URL, la conexion y el tiempo de espera.");
  }

  if (!response.ok) {
    let detail = "";
    if (response.headers.get("content-type")?.includes("application/json")) {
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error(`El servicio rechazo la solicitud (HTTP ${response.status}) y devolvio JSON invalido.`);
      }
      const description = payload?.detail ?? payload?.message;
      if (typeof description === "string") {
        detail = ` ${description.replaceAll(token, "[REDACTED]").replace(/[\r\n]/g, " ").slice(0, 500)}`;
      }
    }
    const hint = response.status === 401 || response.status === 403
      ? " Revisa token_notification_service en .dev.vars y los permisos del endpoint."
      : " Revisa el servicio de notificaciones.";
    throw new Error(`El servicio rechazo la solicitud (HTTP ${response.status}).${detail}${hint}`);
  }

  console.log(`Mensaje de prueba aceptado (HTTP ${response.status}). Confirma su llegada en Telegram.`);
}

try {
  await main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
