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
    ["timeoutMs", 1, 300000],
    ["refreshMs", 1000, 2147483647]
  ]) {
    if (!Number.isInteger(monitoring[key]) || monitoring[key] < min || monitoring[key] > max) {
      throw new Error(`monitoring.${key} debe estar entre ${min} y ${max} ms`);
    }
  }
  if (typeof monitoring.liveCheckOnEntry !== "boolean") {
    throw new Error("monitoring.liveCheckOnEntry debe ser booleano");
  }
  if (value.notifications !== undefined) {
    const { notifications } = value;
    if (!notifications || typeof notifications.enabled !== "boolean" ||
        typeof notifications.message !== "string" ||
        (notifications.enabled && !notifications.message.trim())) {
      throw new Error("notifications requiere enabled booleano y message no vacío");
    }
    requireHttpsUrl(notifications.url, "notifications.url", !notifications.enabled);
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
      "monitor.lastChecked"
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
  }
  return value;
}
