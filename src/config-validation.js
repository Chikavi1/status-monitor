function requireHttpsUrl(value, field, optional = false) {
  if (optional && value === "") return;
  if (typeof value !== "string") throw new Error(`${field} debe ser una URL HTTPS`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} debe ser una URL HTTPS válida`);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(`${field} debe ser una URL HTTPS sin credenciales`);
  }
}

export function validateConfig(value) {
  if (!value || typeof value !== "object" || !value.site || !value.monitoring ||
      !Array.isArray(value.monitors)) {
    throw new Error("La configuración requiere site, monitoring y monitors");
  }
  const { site, monitoring, monitors } = value;
  if (typeof site.title !== "string" || !site.title.trim() ||
      typeof site.companyName !== "string") {
    throw new Error("site.title y site.companyName deben ser textos válidos");
  }
  requireHttpsUrl(site.logoUrl, "site.logoUrl", true);
  requireHttpsUrl(site.faviconUrl, "site.faviconUrl", true);
  if (!["light", "dark", "auto"].includes(site.theme)) {
    throw new Error("site.theme debe ser light, dark o auto");
  }
  for (const key of ["operational", "degraded", "outage"]) {
    if (typeof site.colors?.[key] !== "string" ||
        !/^#[0-9a-f]{6}$/i.test(site.colors[key])) {
      throw new Error(`site.colors.${key} debe ser un color hexadecimal de seis dígitos`);
    }
  }
  for (const key of ["showDescriptions", "showLatency", "showHistory"]) {
    if (typeof site[key] !== "boolean") throw new Error(`site.${key} debe ser booleano`);
  }
  for (const [key, min, max] of [
    ["timeoutMs", 1, 5000],
    ["refreshMs", 1000, 2147483647]
  ]) {
    if (!Number.isInteger(monitoring[key]) || monitoring[key] < min || monitoring[key] > max) {
      throw new Error(`monitoring.${key} debe estar entre ${min} y ${max} ms`);
    }
  }
  for (const [key, fallback, min, max] of [
    ["concurrency", 4, 1, 4],
    ["maxHealthRequests", 32, 2, 40],
    ["confirmationDelayMs", 10000, 0, 15000],
    ["failureThreshold", 2, 2, 5],
    ["recoveryThreshold", 2, 2, 5]
  ]) {
    monitoring[key] ??= fallback;
    if (!Number.isInteger(monitoring[key]) || monitoring[key] < min || monitoring[key] > max) {
      throw new Error(`monitoring.${key} debe estar entre ${min} y ${max}`);
    }
  }
  // Retained as an accepted legacy option, but visits never trigger probes.
  monitoring.liveCheckOnEntry = false;
  if (value.notifications !== undefined) {
    const { notifications } = value;
    if (!notifications || typeof notifications.enabled !== "boolean" ||
        typeof notifications.message !== "string" ||
        (notifications.enabled && !notifications.message.trim())) {
      throw new Error("notifications requiere enabled booleano y message no vacío");
    }
    requireHttpsUrl(notifications.url, "notifications.url", !notifications.enabled);
    if (notifications.timeZone !== undefined) {
      if (typeof notifications.timeZone !== "string" || !notifications.timeZone.trim()) {
        throw new Error("notifications.timeZone debe ser una zona horaria válida");
      }
      try {
        new Intl.DateTimeFormat("es-MX", { timeZone: notifications.timeZone });
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        throw new Error("notifications.timeZone debe ser una zona horaria válida");
      }
    }
    if (notifications.actions !== undefined) {
      if (!Array.isArray(notifications.actions)) {
        throw new Error("notifications.actions debe ser una lista de botones");
      }
      for (const [index, action] of notifications.actions.entries()) {
        if (!action || typeof action.label !== "string" || !action.label.trim()) {
          throw new Error(`notifications.actions.${index}.label debe ser un texto no vacío`);
        }
        requireHttpsUrl(action.url, `notifications.actions.${index}.url`);
      }
    }
    const supportedVariables = new Set([
      "previousStatus",
      "monitor.id",
      "monitor.name",
      "monitor.description",
      "monitor.url",
      "monitor.status",
      "monitor.httpStatus",
      "monitor.responseTime",
      "monitor.error",
      "monitor.lastChecked",
      "monitor.state",
      "event.id",
      "incident.startedAt",
      "incident.durationSeconds"
    ]);
    for (const [, variable] of notifications.message.matchAll(/{{\s*([^{}]+?)\s*}}/g)) {
      if (!supportedVariables.has(variable)) {
        throw new Error(`Variable de notificación no soportada: ${variable}`);
      }
    }
  }
  const ids = new Set();
  for (const monitor of monitors) {
    if (!monitor || typeof monitor.id !== "string" ||
        !/^[a-z0-9][a-z0-9_-]*$/.test(monitor.id) || ids.has(monitor.id)) {
      throw new Error("Cada monitor necesita un id único con letras minúsculas, números, guiones o guiones bajos");
    }
    ids.add(monitor.id);
    if (typeof monitor.name !== "string" || !monitor.name.trim() ||
        typeof monitor.description !== "string") {
      throw new Error(`El monitor ${monitor.id} necesita name y description válidos`);
    }
    if (monitor.enabled !== undefined && typeof monitor.enabled !== "boolean") {
      throw new Error(`monitors.${monitor.id}.enabled debe ser booleano`);
    }
    requireHttpsUrl(monitor.url, `monitors.${monitor.id}.url`);
    monitor.criticality ??= "critical";
    if (!["critical", "secondary"].includes(monitor.criticality)) {
      throw new Error(`monitors.${monitor.id}.criticality debe ser critical o secondary`);
    }
    monitor.intervalSeconds ??= monitor.criticality === "critical" ? 60 : 300;
    if (!Number.isInteger(monitor.intervalSeconds) || monitor.intervalSeconds < 60 ||
        monitor.intervalSeconds > 86400 || monitor.intervalSeconds % 60 !== 0) {
      throw new Error(`monitors.${monitor.id}.intervalSeconds debe ser un múltiplo de 60 entre 60 y 86400`);
    }
    monitor.timeoutMs ??= monitoring.timeoutMs;
    if (!Number.isInteger(monitor.timeoutMs) || monitor.timeoutMs < 1 || monitor.timeoutMs > 5000) {
      throw new Error(`monitors.${monitor.id}.timeoutMs debe estar entre 1 y 5000`);
    }
    if (monitor.degradedAfterMs !== undefined &&
        (!Number.isInteger(monitor.degradedAfterMs) || monitor.degradedAfterMs < 1)) {
      throw new Error(`monitors.${monitor.id}.degradedAfterMs debe ser positivo`);
    }
    if (monitor.expectedStatuses !== undefined &&
        (!Array.isArray(monitor.expectedStatuses) || !monitor.expectedStatuses.length ||
         monitor.expectedStatuses.some(code => !Number.isInteger(code) || code < 200 || code > 299))) {
      throw new Error(`monitors.${monitor.id}.expectedStatuses requiere códigos 2xx`);
    }
    if (monitor.expectedBody !== undefined) {
      const body = monitor.expectedBody;
      if (!body || typeof body.path !== "string" || !/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/.test(body.path) ||
          !Object.hasOwn(body, "value") ||
          (body.value !== null && !["string", "number", "boolean"].includes(typeof body.value))) {
        throw new Error(`monitors.${monitor.id}.expectedBody requiere path y value escalar`);
      }
    }
  }
  return value;
}
